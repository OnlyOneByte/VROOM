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
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAll, lockRows, rowLock } from '../../db/row-locks';
import {
  auditEvents,
  expenses,
  photos,
  reminders,
  roleAssignments,
  roles,
  serverSettings,
  sessions,
  userPreferences,
  userProviders,
  users,
  vehicleShares,
  vehicles,
  vehicleTransfers,
} from '../../db/schema';
import { holdRoleManagers, leavesAnAdmin } from '../../permissions/role-managers';
import { logger } from '../../utils/logger';
import { auditRow } from '../audit/audit-log';
import { UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import {
  copyLeaverPhotos,
  holdsAnyPhoto,
  type OthersPhotosAtItsStorage,
  othersPhotosAtItsStorage,
  recipientLocks,
} from './deletion-photo-copy';
import { photoEntityOwner } from './deletion-photo-sql';
import { DEMO_USER_ID } from './demo-account';

export const PURGE_BATCH_SIZE = 25;

export type PurgeBlocker =
  | 'not_due'
  | 'shared'
  | 'last_admin'
  | 'photos_elsewhere'
  | 'server_ai_provider'
  | 'expenses_moved';

export type PurgeOutcome = 'purged' | PurgeBlocker;

export type PurgeTally = Record<PurgeOutcome | 'failed', number>;

interface DueRequest {
  id: string;
  dueAt: Date | null;
}

const share = (rows: SQL): LockTarget => ({ strength: 'share', rows });
const update = (rows: SQL): LockTarget => ({ strength: 'update', rows });

export function locksOnItsOwnRows(userId: string): LockTarget[] {
  return [
    share(sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}`),
    update(
      sql`select 1 from ${vehicles} where ${eq(vehicles.userId, userId)} order by ${vehicles.id}`
    ),
  ];
}

async function carsWithExpensesBy(tx: AppHandle, userId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ id: expenses.vehicleId })
    .from(expenses)
    .where(eq(expenses.createdBy, userId));
  return rows.map((row) => row.id).sort();
}

function carLocks(cars: readonly string[]): LockTarget[] {
  if (cars.length === 0) return [];
  return [
    {
      strength: 'no key update',
      rows: sql`select 1 from ${vehicles} where ${inArray(vehicles.id, [...cars])} order by ${vehicles.id}`,
    },
  ];
}

async function hasExpensesOffCars(
  tx: AppHandle,
  userId: string,
  cars: readonly string[]
): Promise<boolean> {
  const off = await tx
    .select({ id: expenses.id })
    .from(expenses)
    .where(and(eq(expenses.createdBy, userId), notInArray(expenses.vehicleId, [...cars])))
    .limit(1);
  return off.length > 0;
}

async function lockCarsWithItsExpenses(tx: AppHandle, userId: string): Promise<boolean> {
  if (!dbCapabilities().rowLocks) return true;
  const cars = await carsWithExpensesBy(tx, userId);
  await lockAll(tx, carLocks(cars));
  return !(await hasExpensesOffCars(tx, userId, cars));
}

function locksAheadOfTheAccount(userId: string): LockTarget[] {
  return [
    share(
      sql`select 1 from ${vehicleShares} where ${or(eq(vehicleShares.ownerId, userId), eq(vehicleShares.sharedWithId, userId))} order by ${vehicleShares.id}`
    ),
    update(
      sql`select 1 from ${userProviders} where ${eq(userProviders.userId, userId)} order by ${userProviders.id}`
    ),
    update(sql`select 1 from ${roles} where ${eq(roles.ownerUserId, userId)} order by ${roles.id}`),
    update(
      sql`select 1 from ${reminders} where ${eq(reminders.userId, userId)} order by ${reminders.id}`
    ),
  ];
}

async function lockDueAccount(tx: AppHandle, userId: string, now: Date): Promise<boolean> {
  const due = and(eq(users.id, userId), lte(users.deletionDueAt, now), ne(users.id, DEMO_USER_ID));
  const rows = await rawAll(
    tx,
    sql`select ${users.id} from ${users} where ${due}${rowLock('update')}`
  );
  if (rows.length === 0) return false;
  await lockRows(tx, 'update', [
    sql`select 1 from ${sessions} where ${eq(sessions.userId, userId)} order by ${sessions.id}`,
  ]);
  return true;
}

function linkedCarOf(tx: AppHandle, userId: string): SQL | undefined {
  const anyShare = tx
    .select({ id: vehicleShares.id })
    .from(vehicleShares)
    .where(eq(vehicleShares.vehicleId, vehicles.id));
  const openTransfer = tx
    .select({ id: vehicleTransfers.id })
    .from(vehicleTransfers)
    .where(
      and(eq(vehicleTransfers.vehicleId, vehicles.id), eq(vehicleTransfers.status, 'pending'))
    );
  return and(eq(vehicles.userId, userId), or(exists(anyShare), exists(openTransfer)));
}

// decided_at is stamped at plan time; the margin exceeds any request's duration, so an unknown order refuses.
const ACCEPT_CLOCK_MARGIN = 24 * 60 * 60;

function acceptedNearOrAfterGraceStart(tx: AppHandle, userId: string): SQL | undefined {
  const graceStart = tx
    .select({ at: users.deletionRequestedAt })
    .from(users)
    .where(eq(users.id, userId));
  const accepted = tx
    .select({ id: vehicleTransfers.id })
    .from(vehicleTransfers)
    .where(
      and(
        eq(vehicleTransfers.vehicleId, vehicles.id),
        eq(vehicleTransfers.toUserId, userId),
        eq(vehicleTransfers.status, 'accepted'),
        or(
          isNull(vehicleTransfers.decidedAt),
          sql`(${graceStart}) is null`,
          sql`${vehicleTransfers.decidedAt} >= (${graceStart}) - ${ACCEPT_CLOCK_MARGIN}`
        )
      )
    );
  return and(eq(vehicles.userId, userId), exists(accepted));
}

export async function hasLinkedCar(tx: AppHandle, userId: string): Promise<boolean> {
  const linked = await tx
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(or(linkedCarOf(tx, userId), acceptedNearOrAfterGraceStart(tx, userId)))
    .limit(1);
  return linked.length > 0;
}

export function noLinkedCarOf(db: AppHandle, userId: string): SQL {
  return notExists(db.select({ id: vehicles.id }).from(vehicles).where(linkedCarOf(db, userId)));
}

function linkedCarsCounted(db: AppHandle, userId: string) {
  return db
    .select({ count: sql<number>`cast(count(*) as integer)`.mapWith(Number) })
    .from(vehicles)
    .where(linkedCarOf(db, userId));
}

export function linkedCarCountOf(db: AppHandle, userId: string): SQL<number> {
  return sql<number>`(${linkedCarsCounted(db, userId)})`.mapWith(Number);
}

const nothingAtItsStorage = (): OthersPhotosAtItsStorage => ({
  waiting: false,
  dropped: new Map(),
});

async function classifiedUnderRecipientLocks(
  tx: AppHandle,
  userId: string
): Promise<OthersPhotosAtItsStorage> {
  await lockInTurn(tx, recipientLocks(userId));
  return othersPhotosAtItsStorage(tx, userId);
}

async function photosLeftBehind(
  tx: AppHandle,
  userId: string
): Promise<Map<string, number> | null> {
  const atItsStorage = (await holdsAnyPhoto(tx, userId))
    ? await classifiedUnderRecipientLocks(tx, userId)
    : nothingAtItsStorage();
  if (atItsStorage.waiting) return null;
  const namingIt = await tx
    .select({ id: photos.id })
    .from(photos)
    .where(and(eq(photos.userId, userId), sql`${photoEntityOwner()} <> ${userId}`))
    .limit(1);
  return namingIt.length > 0 ? null : atItsStorage.dropped;
}

async function serverUsesItsProvider(tx: AppHandle, userId: string): Promise<boolean> {
  const its = tx
    .select({ id: userProviders.id })
    .from(userProviders)
    .where(eq(userProviders.userId, userId));
  const bound = await tx
    .select({ id: serverSettings.id })
    .from(serverSettings)
    .where(
      or(
        inArray(serverSettings.aiLlmProviderId, its),
        inArray(serverSettings.aiVisionProviderId, its)
      )
    )
    .limit(1);
  return bound.length > 0;
}

const createdOnOthersCars = (userId: string) =>
  and(eq(expenses.createdBy, userId), ne(expenses.userId, userId));

class ExpensesMovedWhileLocking extends Error {}

async function lockInTurn(tx: AppHandle, targets: readonly LockTarget[]): Promise<void> {
  for (const target of targets) await lockAll(tx, [target]);
}

type Verdict = { blocker: PurgeBlocker } | { dropped: Map<string, number> };

async function verdictOf(tx: AppHandle, userId: string, now: Date): Promise<Verdict> {
  await lockInTurn(tx, locksOnItsOwnRows(userId));
  if (!(await lockCarsWithItsExpenses(tx, userId))) throw new ExpensesMovedWhileLocking();
  await lockInTurn(tx, locksAheadOfTheAccount(userId));
  if (!(await lockDueAccount(tx, userId, now))) return { blocker: 'not_due' };
  if (await hasLinkedCar(tx, userId)) return { blocker: 'shared' };
  if (!(await leavesAnAdmin(tx, userId))) return { blocker: 'last_admin' };
  const dropped = await photosLeftBehind(tx, userId);
  if (!dropped) return { blocker: 'photos_elsewhere' };
  if (await serverUsesItsProvider(tx, userId)) return { blocker: 'server_ai_provider' };
  return { dropped };
}

async function removeItsPhotosAndStorage(tx: AppHandle, userId: string): Promise<void> {
  await tx.delete(photos).where(sql`${photoEntityOwner()} = ${userId}`);
  await tx.delete(userProviders).where(eq(userProviders.userId, userId));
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

function laterVersion(): SQL<Date> {
  const step = UPDATED_AT_STEP_MS / 1000;
  const wallClock = Math.floor(Date.now() / 1000);
  return sql<Date>`case when ${expenses.updatedAt} >= ${wallClock} then ${expenses.updatedAt} + ${step} else ${wallClock} end`;
}

async function attributeToFormerMember(tx: AppHandle, userId: string, now: Date): Promise<void> {
  await tx
    .update(expenses)
    .set({ createdBy: null, createdByDeletedAt: now, updatedAt: laterVersion() })
    .where(createdOnOthersCars(userId));
}

async function recordDroppedPhotos(
  tx: AppHandle,
  counts: Map<string, number>,
  now: Date
): Promise<void> {
  if (counts.size === 0) return;
  await tx.insert(auditEvents).values(
    [...counts].map(([recipientId, count]) => ({
      id: createId(),
      ...auditRow({
        action: 'account.photos_dropped',
        actorUserId: null,
        actorKind: 'system',
        targetType: 'user',
        targetId: recipientId,
        details: { count },
      }),
      occurredAt: now.getTime(),
    }))
  );
}

async function removeAccount(
  tx: AppHandle,
  userId: string,
  dropped: Map<string, number>,
  now: Date
): Promise<void> {
  await recordDroppedPhotos(tx, dropped, now);
  await removeItsPhotosAndStorage(tx, userId);
  await keepRolesOthersHold(tx, userId);
  await attributeToFormerMember(tx, userId, now);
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
      const verdict = await verdictOf(tx, userId, now);
      if ('blocker' in verdict) return verdict.blocker;
      await removeAccount(tx, userId, verdict.dropped, now);
      return 'purged';
    });
  } catch (error) {
    if (error instanceof ExpensesMovedWhileLocking) return 'expenses_moved';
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

async function tryPurge(request: DueRequest, now: Date): Promise<PurgeOutcome | 'failed'> {
  const userId = request.id;
  try {
    if (request.dueAt) await copyLeaverPhotos({ id: userId, dueAt: request.dueAt }, now);
    const outcome = await purgeAccount(userId, now);
    if (outcome !== 'purged' && outcome !== 'not_due') {
      logger.info('Account deletion stays blocked', { userId, reason: outcome });
    }
    return outcome;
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
    last_admin: 0,
    photos_elsewhere: 0,
    server_ai_provider: 0,
    expenses_moved: 0,
    failed: 0,
  };
  let after: DueRequest | null = null;
  for (;;) {
    const page = await duePage(now, after);
    for (const request of page) tally[await tryPurge(request, now)]++;
    if (page.length < PURGE_BATCH_SIZE) return tally;
    after = page[page.length - 1] ?? null;
  }
}
