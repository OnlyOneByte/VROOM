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
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { type LockStrength, lockRows, rowLock } from '../../db/row-locks';
import {
  auditEvents,
  expenses,
  photoRefs,
  photos,
  reminderNotifications,
  reminders,
  roleAssignments,
  roles,
  sessions,
  shareNotifications,
  userPreferences,
  userProviders,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { holdRoleManagers, leavesAnAdmin } from '../../permissions/role-managers';
import { logger } from '../../utils/logger';
import { auditRow } from '../audit/audit-log';
import { nextUpdatedAtFor } from '../expenses/updated-at';
import { sharedCarsOf } from './deletion';
import { DEMO_USER_ID } from './demo-account';

export const PURGE_BATCH_SIZE = 25;

export type PurgeOutcome = 'purged' | 'not_due' | 'shared' | 'handing_over' | 'last_admin';

export type PurgeTally = Record<PurgeOutcome | 'failed', number>;

interface DueRequest {
  id: string;
  dueAt: Date | null;
}

class StorageStillRead extends Error {}

function carsTheAccountTouches(userId: string) {
  const authored = sql`select ${expenses.vehicleId} from ${expenses} where ${eq(expenses.createdBy, userId)}`;
  return sql`select 1 from ${vehicles} where ${or(eq(vehicles.userId, userId), sql`${vehicles.id} in (${authored})`)} order by ${vehicles.id}`;
}

async function lockInTurn(tx: AppHandle, strength: LockStrength, rows: readonly SQL[]) {
  for (const row of rows) await lockRows(tx, strength, [row]);
}

async function lockAheadOfTheAccount(tx: AppHandle, userId: string): Promise<void> {
  await lockInTurn(tx, 'share', [
    sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}`,
    carsTheAccountTouches(userId),
    sql`select 1 from ${vehicleShares} where ${or(eq(vehicleShares.ownerId, userId), eq(vehicleShares.sharedWithId, userId))} order by ${vehicleShares.id}`,
  ]);
  await lockInTurn(tx, 'update', [
    sql`select 1 from ${userProviders} where ${eq(userProviders.userId, userId)} order by ${userProviders.id}`,
    sql`select 1 from ${roles} where ${eq(roles.ownerUserId, userId)} order by ${roles.id}`,
    sql`select 1 from ${reminders} where ${eq(reminders.userId, userId)} order by ${reminders.id}`,
  ]);
}

async function lockDueAccount(tx: AppHandle, userId: string, now: Date): Promise<boolean> {
  const due = and(eq(users.id, userId), lte(users.deletionDueAt, now), ne(users.id, DEMO_USER_ID));
  const rows = await rawAll(
    tx,
    sql`select ${users.id} from ${users} where ${due}${rowLock('no key update')}`
  );
  if (rows.length === 0) return false;
  await lockRows(tx, 'update', [
    sql`select 1 from ${sessions} where ${eq(sessions.userId, userId)} order by ${sessions.id}`,
  ]);
  return true;
}

async function hasSharedCar(tx: AppHandle, userId: string, now: Date): Promise<boolean> {
  return (await sharedCarsOf(tx, userId, now).limit(1)).length > 0;
}

async function blockerOf(
  tx: AppHandle,
  userId: string,
  now: Date
): Promise<Exclude<PurgeOutcome, 'purged' | 'handing_over'> | null> {
  await lockAheadOfTheAccount(tx, userId);
  if (!(await lockDueAccount(tx, userId, now))) return 'not_due';
  if (await hasSharedCar(tx, userId, now)) return 'shared';
  if (!(await leavesAnAdmin(tx, userId))) return 'last_admin';
  return null;
}

async function removeStorageNobodyElseReads(tx: AppHandle, userId: string): Promise<void> {
  const readByOthers = tx
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(and(eq(photoRefs.providerId, userProviders.id), ne(photos.userId, userId)));
  await tx
    .delete(userProviders)
    .where(and(eq(userProviders.userId, userId), notExists(readByOthers)));
  const kept = await tx
    .select({ id: userProviders.id })
    .from(userProviders)
    .where(eq(userProviders.userId, userId))
    .limit(1);
  if (kept.length > 0) throw new StorageStillRead();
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
  const onOthersCars = and(eq(expenses.createdBy, userId), ne(expenses.userId, userId));
  await lockRows(tx, 'update', [
    sql`select 1 from ${expenses} where ${onOthersCars} order by ${expenses.id}`,
  ]);
  const updatedAt = await nextUpdatedAtFor(tx, onOthersCars);
  await tx
    .update(expenses)
    .set({ createdBy: null, createdByDeletedAt: now, updatedAt })
    .where(onOthersCars);
}

async function keepOthersNotifications(tx: AppHandle, userId: string): Promise<void> {
  const ownCars = tx.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId));
  await tx
    .update(shareNotifications)
    .set({ vehicleId: null })
    .where(
      and(ne(shareNotifications.userId, userId), inArray(shareNotifications.vehicleId, ownCars))
    );
  const ownReminders = tx
    .select({ id: reminders.id })
    .from(reminders)
    .where(eq(reminders.userId, userId));
  await tx
    .update(reminderNotifications)
    .set({ reminderId: null })
    .where(
      and(
        ne(reminderNotifications.userId, userId),
        inArray(reminderNotifications.reminderId, ownReminders)
      )
    );
}

async function removeAccount(tx: AppHandle, userId: string, now: Date): Promise<void> {
  await removeStorageNobodyElseReads(tx, userId);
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

export async function purgeAccount(userId: string, now = new Date()): Promise<PurgeOutcome> {
  try {
    return await appContext().asyncDb.transaction(async (tx) => {
      await holdRoleManagers(tx);
      const blocker = await blockerOf(tx, userId, now);
      if (blocker) return blocker;
      await removeAccount(tx, userId, now);
      return 'purged';
    });
  } catch (error) {
    if (error instanceof StorageStillRead) return 'handing_over';
    throw error;
  }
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
