import { createId } from '@paralleldrive/cuid2';
import {
  aliasedTable,
  and,
  asc,
  eq,
  exists,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelect, rawAll, sqlTrue } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { type LockTarget, rowLock, writeUnderLocks } from '../../db/row-locks';
import {
  auditEvents,
  expenses,
  insurancePolicies,
  photoRefs,
  photos,
  sessions,
  trips,
  userProviders,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { AppError, ForbiddenError, NotFoundError } from '../../errors';
import { ROLE_MANAGE_PERMISSION, resolverFor } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import {
  hasRoleManager,
  holdRoleManagers,
  keepingARoleManager,
} from '../../permissions/role-managers';
import { FULL_ADMIN_PERMISSIONS } from '../../permissions/server-admins';
import { logger } from '../../utils/logger';
import { auditRow } from '../audit/audit-log';
import { nextUpdatedAtFor } from '../expenses/updated-at';
import { notExpired } from '../shares/repository';
import { vehicleLabel } from '../transfers/repository';
import { DEMO_USER_ID } from './demo';

export const DELETION_GRACE_DAYS = 7;
export const SHARED_VEHICLE_LIST_LIMIT = 50;
export const DUE_DELETION_BATCH = 100;
const GRACE_SECONDS = DELETION_GRACE_DAYS * 24 * 60 * 60;
const SERVER: Resource = { kind: 'server' };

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
  purgeAt: number | null;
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
  purgeAt: number;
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

const otherRefs = aliasedTable(photoRefs, 'other_refs');
const otherProviders = aliasedTable(userProviders, 'other_providers');

function photosOthersReadFrom(db: AppHandle, userId: string) {
  return db
    .select({ id: photoRefs.id })
    .from(photoRefs)
    .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
    .innerJoin(photos, eq(photos.id, photoRefs.photoId))
    .where(
      and(
        eq(userProviders.userId, userId),
        eq(photoRefs.status, 'active'),
        ne(photos.userId, userId),
        notExists(
          db
            .select({ id: otherRefs.id })
            .from(otherRefs)
            .innerJoin(otherProviders, eq(otherProviders.id, otherRefs.providerId))
            .where(
              and(
                eq(otherRefs.photoId, photoRefs.photoId),
                eq(otherRefs.status, 'active'),
                ne(otherProviders.userId, userId)
              )
            )
        )
      )
    );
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
      requestedAt: users.deletionRequestedAt,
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
    purgeAt: first?.requestedAt ? secondsOf(first.requestedAt) + GRACE_SECONDS : null,
    removes: {
      vehicles: first?.vehicles ?? 0,
      expenses: first?.expenses ?? 0,
      photos: first?.photos ?? 0,
      trips: first?.trips ?? 0,
      insurancePolicies: first?.insurancePolicies ?? 0,
    },
  };
}

export interface DeletionTarget {
  id: string;
  managesRoles: boolean;
  fullAdmin: boolean;
}

export interface DeletionActor {
  id: string;
  managesRoles: boolean;
}

async function targetOf(tx: AppHandle, userId: string): Promise<DeletionTarget> {
  const resolver = await resolverFor(userId, [SERVER], tx);
  return {
    id: userId,
    managesRoles: resolver.can(ROLE_MANAGE_PERMISSION, SERVER).allow,
    fullAdmin: FULL_ADMIN_PERMISSIONS.every((permission) => resolver.can(permission, SERVER).allow),
  };
}

async function refuseLastAdmin(tx: AppHandle, target: DeletionTarget): Promise<void> {
  if (!target.managesRoles) return;
  const needs = target.fullAdmin ? FULL_ADMIN_PERMISSIONS : undefined;
  if (!(await hasRoleManager(tx, target.id, needs))) throw new LastAdminError();
}

type ScheduleOutcome = ScheduledDeletion | { shared: true };

const REQUESTED_AT = sql.identifier(users.deletionRequestedAt.name);

const userLock = (userId: string): LockTarget => ({
  strength: 'no key update',
  rows: sql`select 1 from ${users} where ${users.id} = ${userId}`,
});

function requestUpdate(db: AppHandle, userId: string, now: Date): SQL {
  const open = and(
    eq(users.id, userId),
    isNull(users.deletionRequestedAt),
    notExists(sharedCarsOf(db, userId, now))
  );
  return sql`update ${users} set ${REQUESTED_AT} = ${secondsOf(now)} where ${open} returning ${REQUESTED_AT}`;
}

function pendingRequest(userId: string): SQL {
  return sql`select ${REQUESTED_AT} from ${users} where ${and(eq(users.id, userId), isNotNull(users.deletionRequestedAt))}`;
}

function scheduledAudit(actorId: string, targetId: string, now: Date) {
  return {
    id: createId(),
    ...auditRow({
      action: 'account.deletion_scheduled',
      actorUserId: actorId,
      targetType: 'user',
      targetId,
      details: { graceDays: DELETION_GRACE_DAYS },
    }),
    occurredAt: now.getTime(),
  };
}

function outcomeOf(requestedAt: number | string | Date | null | undefined): ScheduleOutcome {
  if (requestedAt === null || requestedAt === undefined) return { shared: true };
  const at = requestedAt instanceof Date ? secondsOf(requestedAt) : Number(requestedAt);
  return { requestedAt: at, purgeAt: at + GRACE_SECONDS };
}

async function writeRequestInOneStatement(
  db: AppHandle,
  actorId: string,
  userId: string,
  now: Date
): Promise<ScheduleOutcome> {
  const audit = insertSelect(
    auditEvents,
    scheduledAudit(actorId, userId, now),
    sql`where exists (select 1 from r)`
  );
  const write = sql`with r as (${requestUpdate(db, userId, now)}), p as (${pendingRequest(userId)}), a as (${audit} returning 1), d as (delete from ${sessions} where ${sessions.userId} = ${userId} and (exists (select 1 from r) or exists (select 1 from p)) returning 1) select coalesce((select ${REQUESTED_AT} from r), (select ${REQUESTED_AT} from p limit 1)) as requested_at`;
  const [row] = await writeUnderLocks<{ requested_at: number | string | null }>(
    db,
    [userLock(userId)],
    write
  );
  return outcomeOf(row?.requested_at);
}

async function writeRequestInSteps(
  tx: AppHandle,
  actorId: string,
  userId: string,
  now: Date
): Promise<ScheduleOutcome> {
  const [inserted] = await rawAll<{ deletion_requested_at: number | string }>(
    tx,
    requestUpdate(tx, userId, now)
  );
  if (inserted) await tx.insert(auditEvents).values(scheduledAudit(actorId, userId, now));
  const [existing] = inserted
    ? []
    : await tx
        .select({ at: users.deletionRequestedAt })
        .from(users)
        .where(and(eq(users.id, userId), isNotNull(users.deletionRequestedAt)));
  const outcome = outcomeOf(inserted?.deletion_requested_at ?? existing?.at);
  if (!('shared' in outcome)) await tx.delete(sessions).where(eq(sessions.userId, userId));
  return outcome;
}

function writeRequest(
  db: AppHandle,
  actorId: string,
  userId: string,
  now: Date
): Promise<ScheduleOutcome> {
  if (dbCapabilities().oneStatement) return writeRequestInOneStatement(db, actorId, userId, now);
  if (inAsyncTransaction()) return writeRequestInSteps(db, actorId, userId, now);
  return appContext().asyncDb.transaction((tx) => writeRequestInSteps(tx, actorId, userId, now));
}

export async function scheduleDeletion(
  actor: DeletionActor,
  target: DeletionTarget,
  now = new Date()
): Promise<ScheduledDeletion> {
  const db = appContext().asyncDb;
  const outcome = target.managesRoles
    ? await db.transaction(async (tx) => {
        await holdRoleManagers(tx);
        await refuseLastAdmin(tx, target);
        return writeRequest(tx, actor.id, target.id, now);
      })
    : await writeRequest(db, actor.id, target.id, now);
  if ('shared' in outcome) {
    throw new SharedVehiclesError((await deletionPreview(target.id, now)).sharedVehicles);
  }
  return outcome;
}

export async function adminTarget(actor: DeletionActor, targetId: string): Promise<DeletionTarget> {
  if (targetId === DEMO_USER_ID) throw new NotFoundError('Account');
  if (targetId === actor.id) throw new ForbiddenError('Use your own account settings to delete it');
  const db = appContext().asyncDb;
  const [found] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, targetId))
    .limit(1);
  if (!found) throw new NotFoundError('Account');
  const target = await targetOf(db, targetId);
  if (target.managesRoles && !actor.managesRoles) {
    throw new ForbiddenError('Only someone who can manage roles can delete this account');
  }
  return target;
}

export async function cancelPendingDeletion(db: AppHandle, userId: string): Promise<boolean> {
  const cancelled = await db
    .update(users)
    .set({ deletionRequestedAt: null })
    .where(and(eq(users.id, userId), isNotNull(users.deletionRequestedAt)))
    .returning({ id: users.id });
  return cancelled.length > 0;
}

function dueBy(cutoff: number): SQL {
  return and(
    isNotNull(users.deletionRequestedAt),
    lte(users.deletionRequestedAt, new Date(cutoff * 1000))
  ) as SQL;
}

async function dueUserIds(cutoff: number): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ userId: users.id })
    .from(users)
    .where(and(dueBy(cutoff), ne(users.id, DEMO_USER_ID)))
    .orderBy(asc(users.deletionRequestedAt), asc(users.id))
    .limit(DUE_DELETION_BATCH);
  return rows.map((row) => row.userId);
}

type PurgeOutcome = 'purged' | 'not_due' | 'shared_vehicles' | 'photos_handed_over';

async function purgeUnderLocks(
  tx: AppHandle,
  userId: string,
  cutoff: number,
  now: Date
): Promise<PurgeOutcome> {
  const [due] = await rawAll(
    tx,
    sql`select ${users.id} from ${users} where ${and(eq(users.id, userId), dueBy(cutoff))}${rowLock('update')}`
  );
  if (!due) return 'not_due';
  const [blocking] = await tx
    .select({
      shared: sql<boolean>`${exists(sharedCarsOf(tx, userId, now))}`.mapWith(Boolean),
      photos: sql<boolean>`${exists(photosOthersReadFrom(tx, userId))}`.mapWith(Boolean),
    })
    .from(users)
    .where(eq(users.id, userId));
  if (blocking?.shared) return 'shared_vehicles';
  if (blocking?.photos) return 'photos_handed_over';
  await refuseLastAdmin(tx, await targetOf(tx, userId));
  const authored = and(eq(expenses.createdBy, userId), ne(expenses.userId, userId));
  await tx
    .update(expenses)
    .set({ createdByFormerMember: true, updatedAt: await nextUpdatedAtFor(tx, authored) })
    .where(authored);
  await tx.insert(auditEvents).values({
    ...auditRow({
      action: 'account.deletion_completed',
      actorUserId: null,
      actorKind: 'system',
      targetType: 'user',
      targetId: userId,
    }),
    occurredAt: now.getTime(),
  });
  await tx.delete(users).where(eq(users.id, userId));
  return 'purged';
}

export async function purgeAccount(userId: string, now = new Date()): Promise<PurgeOutcome> {
  const cutoff = secondsOf(now) - GRACE_SECONDS;
  return keepingARoleManager(appContext().asyncDb, (tx) =>
    purgeUnderLocks(tx, userId, cutoff, now)
  );
}

export async function purgeDueAccountDeletions(now = new Date()): Promise<number> {
  let purged = 0;
  for (const userId of await dueUserIds(secondsOf(now) - GRACE_SECONDS)) {
    try {
      const outcome = await purgeAccount(userId, now);
      if (outcome === 'purged') purged++;
      else logger.warn('A requested account deletion is waiting', { userId, outcome });
    } catch (error) {
      logger.warn('A requested account deletion was refused', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return purged;
}
