import { createId } from '@paralleldrive/cuid2';
import { and, asc, eq, isNotNull, isNull, notExists, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelect, rawAll, sqlTrue } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { type LockStrength, type LockTarget, lockAll, writeUnderLocks } from '../../db/row-locks';
import {
  auditEvents,
  expenses,
  insurancePolicies,
  photos,
  sessions,
  trips,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { AppError, AuthenticationError } from '../../errors';
import {
  leavesAnAdmin,
  roleManageGrantOf,
  roleManagersLock,
} from '../../permissions/role-managers';
import { auditRow } from '../audit/audit-log';
import { notExpired } from '../shares/repository';
import { vehicleLabel } from '../transfers/repository';
import { storageNoticesInsert } from './deletion-storage-notice';

export const DELETION_GRACE_DAYS = 7;
export const DELETION_GRACE_SECONDS = DELETION_GRACE_DAYS * 24 * 60 * 60;
export const SHARED_VEHICLE_LIST_LIMIT = 50;

const secondsOf = (now: Date) => Math.floor(now.getTime() / 1000);
const dueSecondOf = (now: Date) => secondsOf(now) + DELETION_GRACE_SECONDS;
const countOf = (query: SQL) => sql<number>`(${query})`.mapWith(Number);

export interface SharedVehicle {
  id: string;
  name: string;
  people: number;
}

export interface DeletionPreview {
  graceDays: number;
  sharedVehicles: SharedVehicle[];
  sharedVehicleCount: number;
  dueAt: number | null;
  removes: {
    vehicles: number;
    expenses: number;
    photos: number;
    trips: number;
    insurancePolicies: number;
  };
}

export interface ScheduledDeletion {
  requestedAt: number;
  dueAt: number;
}

export interface DeletionAccount {
  id: string;
  sessionId: string;
  actorId?: string;
}

export interface ScheduleGuard {
  refuse: (tx: AppHandle) => Promise<void>;
  refuseShared: (count: number) => Error;
}

export class SharedVehiclesError extends AppError {
  constructor(vehicles: SharedVehicle[]) {
    super(
      'Hand each shared car over to someone who accepts it, or delete it, before the account is deleted',
      409,
      true,
      { vehicles }
    );
  }

  override get code(): string {
    return 'SHARED_VEHICLES';
  }
}

export class LastAdminError extends AppError {
  constructor() {
    super('Make someone else a full admin before this account is deleted', 409);
  }

  override get code(): string {
    return 'LAST_ADMIN';
  }
}

function activeShare(now: Date): SQL {
  return or(
    eq(vehicleShares.status, 'accepted'),
    and(eq(vehicleShares.status, 'pending'), notExpired(now))
  ) as SQL;
}

function sharedCarsOf(db: AppHandle, ownerId: string, now: Date) {
  return db
    .select({ id: vehicleShares.id })
    .from(vehicleShares)
    .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
    .where(and(eq(vehicles.userId, ownerId), activeShare(now)));
}

export async function sharedCarCount(db: AppHandle, ownerId: string, now: Date): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`cast(count(distinct ${vehicles.id}) as integer)`.mapWith(Number) })
    .from(vehicles)
    .innerJoin(vehicleShares, eq(vehicleShares.vehicleId, vehicles.id))
    .where(and(eq(vehicles.userId, ownerId), activeShare(now)));
  return row?.count ?? 0;
}

function ownedCount(
  table: typeof expenses | typeof photos | typeof trips | typeof insurancePolicies,
  userId: string
) {
  return countOf(
    sql`select cast(count(*) as integer) from ${table} where ${table.userId} = ${userId}`
  );
}

export async function deletionPreview(userId: string, now = new Date()): Promise<DeletionPreview> {
  const db = appContext().asyncDb;
  const shared = db
    .select({
      vehicleId: vehicles.id,
      nickname: vehicles.nickname,
      year: vehicles.year,
      make: vehicles.make,
      model: vehicles.model,
      people: sql<number>`cast(count(*) as integer)`.mapWith(Number).as('people'),
    })
    .from(vehicles)
    .innerJoin(vehicleShares, eq(vehicleShares.vehicleId, vehicles.id))
    .where(and(eq(vehicles.userId, userId), activeShare(now)))
    .groupBy(vehicles.id, vehicles.nickname, vehicles.year, vehicles.make, vehicles.model)
    .orderBy(asc(vehicles.id))
    .limit(SHARED_VEHICLE_LIST_LIMIT)
    .as('shared');
  const rows = await db
    .select({
      vehicleId: shared.vehicleId,
      nickname: shared.nickname,
      year: shared.year,
      make: shared.make,
      model: shared.model,
      people: shared.people,
      sharedVehicleCount: countOf(
        sql`select cast(count(distinct ${vehicles.id}) as integer) from ${vehicles} inner join ${vehicleShares} on ${vehicleShares.vehicleId} = ${vehicles.id} where ${vehicles.userId} = ${userId} and ${activeShare(now)}`
      ),
      vehicles: countOf(
        sql`select cast(count(*) as integer) from ${vehicles} where ${vehicles.userId} = ${userId}`
      ),
      expenses: ownedCount(expenses, userId),
      photos: ownedCount(photos, userId),
      trips: ownedCount(trips, userId),
      insurancePolicies: ownedCount(insurancePolicies, userId),
      dueAt: users.deletionDueAt,
    })
    .from(users)
    .leftJoin(shared, sqlTrue())
    .where(eq(users.id, userId))
    .orderBy(asc(shared.vehicleId));
  const first = rows[0];
  return {
    graceDays: DELETION_GRACE_DAYS,
    sharedVehicles: rows.flatMap((row) =>
      row.vehicleId === null
        ? []
        : [
            {
              id: row.vehicleId,
              name: vehicleLabel({
                nickname: row.nickname,
                year: row.year as number,
                make: row.make as string,
                model: row.model as string,
              }),
              people: row.people ?? 0,
            },
          ]
    ),
    sharedVehicleCount: first?.sharedVehicleCount ?? 0,
    dueAt: first?.dueAt ? secondsOf(first.dueAt) : null,
    removes: {
      vehicles: first?.vehicles ?? 0,
      expenses: first?.expenses ?? 0,
      photos: first?.photos ?? 0,
      trips: first?.trips ?? 0,
      insurancePolicies: first?.insurancePolicies ?? 0,
    },
  };
}

type ScheduleOutcome = ScheduledDeletion | 'shared' | 'signed_out';

interface DeadlineRow {
  requested_at: number | string | null;
  due_at: number | string | null;
}

interface StatementRow extends DeadlineRow {
  live: boolean;
  manager: boolean;
}

const REQUESTED_AT = sql.identifier(users.deletionRequestedAt.name);
const DUE_AT = sql.identifier(users.deletionDueAt.name);
const DEADLINE = sql`${REQUESTED_AT} as requested_at, ${DUE_AT} as due_at`;

const userLock = (userId: string, strength: LockStrength = 'no key update'): LockTarget => ({
  strength,
  rows: sql`select 1 from ${users} where ${users.id} = ${userId}`,
});

function liveSession(sessionId: string): SQL {
  return sql`select 1 from ${sessions} where ${sessions.id} = ${sessionId}`;
}

function armUpdate(
  db: AppHandle,
  account: DeletionAccount,
  now: Date,
  adminsChecked: boolean
): SQL {
  const requestedAt = secondsOf(now);
  const open = and(
    eq(users.id, account.id),
    isNull(users.deletionDueAt),
    sql`exists (${liveSession(account.sessionId)})`,
    notExists(sharedCarsOf(db, account.id, now)),
    adminsChecked ? undefined : sql`not ${roleManageGrantOf(account.id)}`
  );
  return sql`update ${users} set ${REQUESTED_AT} = ${requestedAt}, ${DUE_AT} = ${dueSecondOf(now)} where ${open} returning ${DEADLINE}`;
}

function pendingDeadline(userId: string): SQL {
  return sql`select ${DEADLINE} from ${users} where ${and(eq(users.id, userId), isNotNull(users.deletionDueAt))}`;
}

function scheduledAudit(account: DeletionAccount, now: Date) {
  return {
    id: createId(),
    ...auditRow({
      action: 'account.deletion_scheduled',
      actorUserId: account.actorId ?? account.id,
      targetType: 'user',
      targetId: account.id,
      details: { graceDays: DELETION_GRACE_DAYS },
    }),
    occurredAt: now.getTime(),
  };
}

function outcomeOf(row: DeadlineRow | undefined, live: boolean): ScheduleOutcome {
  if (!live) return 'signed_out';
  if (row?.requested_at != null && row.due_at != null) {
    return { requestedAt: Number(row.requested_at), dueAt: Number(row.due_at) };
  }
  return 'shared';
}

async function writeInOneStatement(
  db: AppHandle,
  account: DeletionAccount,
  now: Date,
  adminsChecked: boolean
): Promise<{ outcome: ScheduleOutcome; manager: boolean }> {
  const audit = insertSelect(
    auditEvents,
    scheduledAudit(account, now),
    sql`where exists (select 1 from r)`
  );
  const notices = storageNoticesInsert(
    account.id,
    dueSecondOf(now),
    now,
    sql`exists (select 1 from r)`
  );
  const manager = adminsChecked ? sql`false` : roleManageGrantOf(account.id);
  const write = sql`with s as (${liveSession(account.sessionId)}), r as (${armUpdate(db, account, now, adminsChecked)}), p as (${pendingDeadline(account.id)}), a as (${audit} returning 1), n as (${notices} returning 1), d as (delete from ${sessions} where ${sessions.userId} = ${account.id} and exists (select 1 from s) and (exists (select 1 from r) or exists (select 1 from p)) returning 1) select coalesce((select requested_at from r), (select requested_at from p)) as requested_at, coalesce((select due_at from r), (select due_at from p)) as due_at, exists (select 1 from s) as live, ${manager} as manager`;
  const locks = adminsChecked ? [] : [...roleManagersLock(), userLock(account.id)];
  const [row] = await writeUnderLocks<StatementRow>(db, locks, write);
  return { outcome: outcomeOf(row, Boolean(row?.live)), manager: Boolean(row?.manager) };
}

async function writeInSteps(
  tx: AppHandle,
  account: DeletionAccount,
  now: Date
): Promise<ScheduleOutcome> {
  const live = (await rawAll(tx, liveSession(account.sessionId))).length > 0;
  if (!live) return 'signed_out';
  const [armed] = await rawAll<DeadlineRow>(tx, armUpdate(tx, account, now, true));
  if (armed) {
    await tx.insert(auditEvents).values(scheduledAudit(account, now));
    await rawAll(tx, storageNoticesInsert(account.id, dueSecondOf(now), now));
  }
  const [pending] = armed ? [] : await rawAll<DeadlineRow>(tx, pendingDeadline(account.id));
  const outcome = outcomeOf(armed ?? pending, live);
  if (typeof outcome !== 'string') {
    await tx.delete(sessions).where(eq(sessions.userId, account.id));
  }
  return outcome;
}

function writeKeepingAnAdmin(
  account: DeletionAccount,
  now: Date,
  guard?: ScheduleGuard
): Promise<ScheduleOutcome> {
  const heldAgainstNewRows = guard ? 'update' : 'no key update';
  return appContext().asyncDb.transaction(async (tx) => {
    await lockAll(tx, [...roleManagersLock(), userLock(account.id, heldAgainstNewRows)]);
    await guard?.refuse(tx);
    if (!(await leavesAnAdmin(tx, account.id))) throw new LastAdminError();
    if (dbCapabilities().oneStatement) {
      return (await writeInOneStatement(tx, account, now, true)).outcome;
    }
    return writeInSteps(tx, account, now);
  });
}

async function writeRequest(
  account: DeletionAccount,
  now: Date,
  guard?: ScheduleGuard
): Promise<ScheduleOutcome> {
  if (guard || !dbCapabilities().oneStatement) return writeKeepingAnAdmin(account, now, guard);
  const { outcome, manager } = await writeInOneStatement(appContext().asyncDb, account, now, false);
  return manager && outcome === 'shared' ? writeKeepingAnAdmin(account, now) : outcome;
}

export async function scheduleDeletion(
  account: DeletionAccount,
  now = new Date(),
  guard?: ScheduleGuard
): Promise<ScheduledDeletion> {
  const outcome = await writeRequest(account, now, guard);
  if (outcome === 'signed_out') {
    throw new AuthenticationError('Sign in again to delete this account');
  }
  if (outcome === 'shared') {
    if (guard) {
      const stillShared = await sharedCarCount(appContext().asyncDb, account.id, now);
      throw guard.refuseShared(Math.max(stillShared, 1));
    }
    throw new SharedVehiclesError((await deletionPreview(account.id, now)).sharedVehicles);
  }
  return outcome;
}

export async function clearDeletion(db: AppHandle, userId: string): Promise<void> {
  await db
    .update(users)
    .set({ deletionRequestedAt: null, deletionDueAt: null })
    .where(and(eq(users.id, userId), isNotNull(users.deletionDueAt)));
}

export async function cancelDeletion(account: DeletionAccount): Promise<boolean> {
  const db = appContext().asyncDb;
  const cancelled = await db
    .update(users)
    .set({ deletionRequestedAt: null, deletionDueAt: null })
    .where(
      and(
        eq(users.id, account.id),
        isNotNull(users.deletionDueAt),
        sql`exists (${liveSession(account.sessionId)})`
      )
    )
    .returning({ id: users.id });
  if (cancelled.length > 0) return true;
  if ((await rawAll(db, liveSession(account.sessionId))).length === 0) {
    throw new AuthenticationError('Sign in again to cancel the deletion');
  }
  return false;
}
