import { createId } from '@paralleldrive/cuid2';
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockAccountRowsForRestore, lockAll, lockTargets, rowLock } from '../../db/row-locks';
import {
  auditEvents,
  expenses,
  roleAssignments,
  roles,
  shareNotifications,
  userProviders,
  users,
  vehicles,
} from '../../db/schema';
import { holdRoleManagers, leavesAnAdmin } from '../../permissions/role-managers';
import { logger } from '../../utils/logger';
import { auditRow } from '../audit/audit-log';
import { handedOver, stillValid } from '../transfers/hand-over-sql';
import { sharedCarsOf } from './deletion';
import { DEMO_USER_ID } from './demo-account';

export const PURGE_BATCH_SIZE = 25;

export type PurgeOutcome = 'purged' | 'not_due' | 'shared' | 'handing_over' | 'last_admin';

export type PurgeTally = Record<PurgeOutcome | 'failed', number>;

interface DueRequest {
  id: string;
  dueAt: Date | null;
}

async function lockDueAccount(tx: AppHandle, userId: string, now: Date): Promise<boolean> {
  const due = and(eq(users.id, userId), lte(users.deletionDueAt, now), ne(users.id, DEMO_USER_ID));
  const rows = await rawAll(
    tx,
    sql`select ${users.id} from ${users} where ${due}${rowLock('no key update')}`
  );
  return rows.length > 0;
}

function handedOverPhotos(userId: string) {
  return sql`select 1 from photos hp where hp.id in (select r.photo_id from ${handedOver} where up.user_id = ${userId})`;
}

async function lockWhatThePurgeReads(tx: AppHandle, userId: string): Promise<void> {
  await lockAccountRowsForRestore(tx, userId);
  await lockAll(tx, [
    ...lockTargets('update', [
      sql`select 1 from ${userProviders} where ${and(eq(userProviders.userId, userId), eq(userProviders.domain, 'storage'))} order by ${userProviders.id}`,
      sql`select 1 from ${roles} where ${eq(roles.ownerUserId, userId)}`,
    ]),
    ...lockTargets('share', [handedOverPhotos(userId)]),
  ]);
}

async function hasSharedCar(tx: AppHandle, userId: string, now: Date): Promise<boolean> {
  return (await sharedCarsOf(tx, userId, now).limit(1)).length > 0;
}

async function recipientStillReads(tx: AppHandle, userId: string): Promise<boolean> {
  const rows = await rawAll(
    tx,
    sql`select h.ref_id from ${handedOver} where up.user_id = ${userId} and ${stillValid} limit 1`
  );
  return rows.length > 0;
}

async function blockerOf(
  tx: AppHandle,
  userId: string,
  now: Date
): Promise<Exclude<PurgeOutcome, 'purged'> | null> {
  if (!(await lockDueAccount(tx, userId, now))) return 'not_due';
  await lockWhatThePurgeReads(tx, userId);
  if (await hasSharedCar(tx, userId, now)) return 'shared';
  if (await recipientStillReads(tx, userId)) return 'handing_over';
  if (!(await leavesAnAdmin(tx, userId))) return 'last_admin';
  return null;
}

async function keepRolesOthersHold(tx: AppHandle, userId: string): Promise<void> {
  const ownCars = tx.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId));
  const heldByOthers = tx
    .select({ id: roleAssignments.id })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.roleId, roles.id),
        ne(roleAssignments.userId, userId),
        or(isNull(roleAssignments.scopeId), notInArray(roleAssignments.scopeId, ownCars))
      )
    );
  await tx
    .update(roles)
    .set({ ownerUserId: null })
    .where(and(eq(roles.ownerUserId, userId), exists(heldByOthers)));
}

async function attributeToFormerMember(tx: AppHandle, userId: string, now: Date): Promise<void> {
  await tx
    .update(expenses)
    .set({ createdBy: null, createdByDeletedAt: now })
    .where(and(eq(expenses.createdBy, userId), ne(expenses.userId, userId)));
}

async function keepOthersNotifications(tx: AppHandle, userId: string): Promise<void> {
  const ownCars = tx.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId));
  await tx
    .update(shareNotifications)
    .set({ vehicleId: null })
    .where(
      and(ne(shareNotifications.userId, userId), inArray(shareNotifications.vehicleId, ownCars))
    );
}

async function removeAccount(tx: AppHandle, userId: string, now: Date): Promise<void> {
  await keepRolesOthersHold(tx, userId);
  await attributeToFormerMember(tx, userId, now);
  await keepOthersNotifications(tx, userId);
  await tx.delete(users).where(eq(users.id, userId));
  await tx.insert(auditEvents).values({
    id: createId(),
    ...auditRow({
      action: 'account.deleted',
      actorUserId: null,
      actorKind: 'system',
      targetType: 'user',
      targetId: userId,
    }),
    occurredAt: now.getTime(),
  });
}

export function purgeAccount(userId: string, now = new Date()): Promise<PurgeOutcome> {
  return appContext().asyncDb.transaction(async (tx) => {
    await holdRoleManagers(tx);
    const blocker = await blockerOf(tx, userId, now);
    if (blocker) return blocker;
    await removeAccount(tx, userId, now);
    return 'purged';
  });
}

function duePage(now: Date, after: DueRequest | null): Promise<DueRequest[]> {
  const pastCursor =
    after?.dueAt == null
      ? undefined
      : or(
          gt(users.deletionDueAt, after.dueAt),
          and(eq(users.deletionDueAt, after.dueAt), gt(users.id, after.id))
        );
  return appContext()
    .asyncDb.select({ id: users.id, dueAt: users.deletionDueAt })
    .from(users)
    .where(and(lte(users.deletionDueAt, now), ne(users.id, DEMO_USER_ID), pastCursor))
    .orderBy(asc(users.deletionDueAt), asc(users.id))
    .limit(PURGE_BATCH_SIZE);
}

async function tryPurge(userId: string, now: Date): Promise<PurgeOutcome | 'failed'> {
  try {
    return await purgeAccount(userId, now);
  } catch (error) {
    logger.error('Account deletion failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

export async function purgeDueDeletions(now = new Date()): Promise<PurgeTally> {
  const tally: PurgeTally = {
    purged: 0,
    not_due: 0,
    shared: 0,
    handing_over: 0,
    last_admin: 0,
    failed: 0,
  };
  let after: DueRequest | null = null;
  for (;;) {
    const page = await duePage(now, after);
    for (const request of page) tally[await tryPurge(request.id, now)]++;
    if (page.length < PURGE_BATCH_SIZE) return tally;
    after = page[page.length - 1] ?? null;
  }
}
