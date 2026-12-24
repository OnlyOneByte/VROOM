import { createId } from '@paralleldrive/cuid2';
import { and, asc, eq, isNotNull, isNull, notExists, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelect, rawAll, sqlTrue } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { type LockTarget, writeUnderLocks } from '../../db/row-locks';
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
import { hasRoleManager, holdRoleManagers } from '../../permissions/role-managers';
import { FULL_ADMIN_PERMISSIONS } from '../../permissions/server-admins';
import { auditRow } from '../audit/audit-log';
import { notExpired } from '../shares/repository';
import { vehicleLabel } from '../transfers/repository';

export const DELETION_GRACE_DAYS = 7;
export const DELETION_GRACE_SECONDS = DELETION_GRACE_DAYS * 24 * 60 * 60;
export const SHARED_VEHICLE_LIST_LIMIT = 50;

const secondsOf = (now: Date) => Math.floor(now.getTime() / 1000);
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
  managesRoles: boolean;
  fullAdmin: boolean;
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

async function refuseLastAdmin(tx: AppHandle, account: DeletionAccount): Promise<void> {
  const needs = account.fullAdmin ? FULL_ADMIN_PERMISSIONS : undefined;
  if (!(await hasRoleManager(tx, account.id, needs))) throw new LastAdminError();
}

type ScheduleOutcome = ScheduledDeletion | 'shared' | 'signed_out';

interface DeadlineRow {
  requested_at: number | string | null;
  due_at: number | string | null;
}

const REQUESTED_AT = sql.identifier(users.deletionRequestedAt.name);
const DUE_AT = sql.identifier(users.deletionDueAt.name);
const DEADLINE = sql`${REQUESTED_AT} as requested_at, ${DUE_AT} as due_at`;

const userLock = (userId: string): LockTarget => ({
  strength: 'no key update',
  rows: sql`select 1 from ${users} where ${users.id} = ${userId}`,
});

function liveSession(sessionId: string): SQL {
  return sql`select 1 from ${sessions} where ${sessions.id} = ${sessionId}`;
}

function armUpdate(db: AppHandle, account: DeletionAccount, now: Date): SQL {
  const requestedAt = secondsOf(now);
  const open = and(
    eq(users.id, account.id),
    isNull(users.deletionDueAt),
    sql`exists (${liveSession(account.sessionId)})`,
    notExists(sharedCarsOf(db, account.id, now))
  );
  return sql`update ${users} set ${REQUESTED_AT} = ${requestedAt}, ${DUE_AT} = ${requestedAt + DELETION_GRACE_SECONDS} where ${open} returning ${DEADLINE}`;
}

function pendingDeadline(userId: string): SQL {
  return sql`select ${DEADLINE} from ${users} where ${and(eq(users.id, userId), isNotNull(users.deletionDueAt))}`;
}

function scheduledAudit(userId: string, now: Date) {
  return {
    id: createId(),
    ...auditRow({
      action: 'account.deletion_scheduled',
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      details: { graceDays: DELETION_GRACE_DAYS },
    }),
    occurredAt: now.getTime(),
  };
}

function outcomeOf(row: DeadlineRow | undefined, live: boolean): ScheduleOutcome {
  if (row?.requested_at != null && row.due_at != null) {
    return { requestedAt: Number(row.requested_at), dueAt: Number(row.due_at) };
  }
  return live ? 'shared' : 'signed_out';
}

async function writeInOneStatement(
  db: AppHandle,
  account: DeletionAccount,
  now: Date
): Promise<ScheduleOutcome> {
  const audit = insertSelect(
    auditEvents,
    scheduledAudit(account.id, now),
    sql`where exists (select 1 from r)`
  );
  const write = sql`with s as (${liveSession(account.sessionId)}), r as (${armUpdate(db, account, now)}), p as (${pendingDeadline(account.id)}), a as (${audit} returning 1), d as (delete from ${sessions} where ${sessions.userId} = ${account.id} and (exists (select 1 from r) or exists (select 1 from p)) returning 1) select coalesce((select requested_at from r), (select requested_at from p)) as requested_at, coalesce((select due_at from r), (select due_at from p)) as due_at, exists (select 1 from s) as live`;
  const [row] = await writeUnderLocks<DeadlineRow & { live: boolean }>(
    db,
    [userLock(account.id)],
    write
  );
  return outcomeOf(row, Boolean(row?.live));
}

async function writeInSteps(
  tx: AppHandle,
  account: DeletionAccount,
  now: Date
): Promise<ScheduleOutcome> {
  const live = (await rawAll(tx, liveSession(account.sessionId))).length > 0;
  const [armed] = live ? await rawAll<DeadlineRow>(tx, armUpdate(tx, account, now)) : [];
  if (armed) await tx.insert(auditEvents).values(scheduledAudit(account.id, now));
  const [pending] = armed ? [] : await rawAll<DeadlineRow>(tx, pendingDeadline(account.id));
  const outcome = outcomeOf(armed ?? pending, live);
  if (typeof outcome !== 'string') {
    await tx.delete(sessions).where(eq(sessions.userId, account.id));
  }
  return outcome;
}

function writeRequest(
  db: AppHandle,
  account: DeletionAccount,
  now: Date
): Promise<ScheduleOutcome> {
  if (dbCapabilities().oneStatement) return writeInOneStatement(db, account, now);
  if (inAsyncTransaction()) return writeInSteps(db, account, now);
  return appContext().asyncDb.transaction((tx) => writeInSteps(tx, account, now));
}

export async function scheduleDeletion(
  account: DeletionAccount,
  now = new Date()
): Promise<ScheduledDeletion> {
  const db = appContext().asyncDb;
  const outcome = account.managesRoles
    ? await db.transaction(async (tx) => {
        await holdRoleManagers(tx);
        await refuseLastAdmin(tx, account);
        return writeRequest(tx, account, now);
      })
    : await writeRequest(db, account, now);
  if (outcome === 'signed_out') {
    throw new AuthenticationError('Sign in again to delete this account');
  }
  if (outcome === 'shared') {
    throw new SharedVehiclesError((await deletionPreview(account.id, now)).sharedVehicles);
  }
  return outcome;
}

export async function cancelDeletion(db: AppHandle, userId: string): Promise<boolean> {
  const cancelled = await db
    .update(users)
    .set({ deletionRequestedAt: null, deletionDueAt: null })
    .where(and(eq(users.id, userId), isNotNull(users.deletionDueAt)))
    .returning({ id: users.id });
  return cancelled.length > 0;
}
