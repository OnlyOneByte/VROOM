import { createId } from '@paralleldrive/cuid2';
import {
  aliasedTable,
  and,
  eq,
  exists,
  gte,
  lte,
  ne,
  notExists,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelect, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import {
  accountEvents,
  expenses,
  insurancePolicies,
  odometerEntries,
  photos,
  reminders,
  sessions,
  trips,
  userProviders,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { AppError } from '../../errors';
import { keepingARoleManager } from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { notExpired } from '../shares/repository';
import { vehicleLabel } from '../transfers/repository';
import type { AccountEventKind } from './account-events';
import { DEMO_USER_ID } from './demo';

export const DELETION_GRACE_DAYS = 7;
const DAY_SECONDS = 24 * 60 * 60;
const GRACE_SECONDS = DELETION_GRACE_DAYS * DAY_SECONDS;
const REQUESTED: AccountEventKind = 'deletion_requested';
const CANCELLED: AccountEventKind = 'deletion_cancelled';

const nowSeconds = () => Math.floor(Date.now() / 1000);
const countOf = (query: SQL) => sql<number>`(${query})`.mapWith(Number);

export interface SharedVehicle {
  id: string;
  name: string;
  people: number;
}

export interface DeletionPreview {
  graceDays: number;
  sharedVehicles: SharedVehicle[];
  removes: {
    vehicles: number;
    expenses: number;
    odometerEntries: number;
    trips: number;
    photos: number;
    reminders: number;
    insurancePolicies: number;
    connectedProviders: number;
    carsSharedWithYou: number;
  };
}

export class SharedVehiclesError extends AppError {
  constructor(vehicles: SharedVehicle[]) {
    super('Hand over or stop sharing these cars before you delete your account', 409, true, {
      vehicles,
    });
  }

  override get code(): string {
    return 'SHARED_VEHICLES';
  }
}

export class LastRoleManagerError extends AppError {
  constructor() {
    super('Give someone else the permission to manage roles before you delete your account', 409);
  }

  override get code(): string {
    return 'LAST_ROLE_MANAGER';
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

const requests = aliasedTable(accountEvents, 'deletion_requests');
const cancels = aliasedTable(accountEvents, 'deletion_cancels');

function uncancelled(db: AppHandle): SQL {
  return notExists(
    db
      .select({ id: cancels.id })
      .from(cancels)
      .where(
        and(
          eq(cancels.userId, requests.userId),
          eq(cancels.kind, CANCELLED),
          gte(cancels.occurredAt, requests.occurredAt)
        )
      )
  );
}

function pendingRequests(db: AppHandle, userId: SQLWrapper | string, requestedBy?: number) {
  return db
    .select({ userId: requests.userId })
    .from(requests)
    .where(
      and(
        eq(requests.userId, userId),
        eq(requests.kind, REQUESTED),
        requestedBy === undefined ? undefined : lte(requests.occurredAt, requestedBy),
        uncancelled(db)
      )
    );
}

type OwnedTable =
  | typeof expenses
  | typeof odometerEntries
  | typeof trips
  | typeof photos
  | typeof reminders
  | typeof insurancePolicies;

function ownedCount(table: OwnedTable, userId: string) {
  return countOf(
    sql`select cast(count(*) as integer) from ${table} where ${table.userId} = ${userId}`
  );
}

export async function deletionPreview(userId: string, now = new Date()): Promise<DeletionPreview> {
  const db = appContext().asyncDb;
  const people = db
    .select({
      vehicleId: vehicleShares.vehicleId,
      people: sql<number>`cast(count(*) as integer)`.mapWith(Number).as('people'),
    })
    .from(vehicleShares)
    .where(activeShare(now))
    .groupBy(vehicleShares.vehicleId)
    .as('people');
  const rows = await db
    .select({
      vehicleId: vehicles.id,
      nickname: vehicles.nickname,
      year: vehicles.year,
      make: vehicles.make,
      model: vehicles.model,
      people: people.people,
      expenses: ownedCount(expenses, userId),
      odometerEntries: ownedCount(odometerEntries, userId),
      trips: ownedCount(trips, userId),
      photos: ownedCount(photos, userId),
      reminders: ownedCount(reminders, userId),
      insurancePolicies: ownedCount(insurancePolicies, userId),
      connectedProviders: countOf(
        sql`select cast(count(*) as integer) from ${userProviders} where ${userProviders.userId} = ${userId} and ${userProviders.domain} <> 'auth'`
      ),
      carsSharedWithYou: countOf(
        sql`select cast(count(*) as integer) from ${vehicleShares} where ${vehicleShares.sharedWithId} = ${userId} and ${vehicleShares.status} = 'accepted'`
      ),
    })
    .from(users)
    .leftJoin(vehicles, eq(vehicles.userId, users.id))
    .leftJoin(people, eq(people.vehicleId, vehicles.id))
    .where(eq(users.id, userId))
    .orderBy(vehicles.id);
  const first = rows[0];
  const owned = rows.filter((row) => row.vehicleId !== null);
  return {
    graceDays: DELETION_GRACE_DAYS,
    sharedVehicles: owned
      .filter((row) => (row.people ?? 0) > 0)
      .map((row) => ({
        id: row.vehicleId as string,
        name: vehicleLabel({
          nickname: row.nickname,
          year: row.year as number,
          make: row.make as string,
          model: row.model as string,
        }),
        people: row.people ?? 0,
      })),
    removes: {
      vehicles: owned.length,
      expenses: first?.expenses ?? 0,
      odometerEntries: first?.odometerEntries ?? 0,
      trips: first?.trips ?? 0,
      photos: first?.photos ?? 0,
      reminders: first?.reminders ?? 0,
      insurancePolicies: first?.insurancePolicies ?? 0,
      connectedProviders: first?.connectedProviders ?? 0,
      carsSharedWithYou: first?.carsSharedWithYou ?? 0,
    },
  };
}

function requestInsert(db: AppHandle, userId: string, at: number, now: Date): SQL {
  return sql`${insertSelect(
    accountEvents,
    { id: createId(), userId, kind: REQUESTED, occurredAt: at },
    sql`where ${notExists(sharedCarsOf(db, userId, now))}`
  )} returning ${sql.identifier(accountEvents.userId.name)}`;
}

async function recordRequest(userId: string, at: number, now: Date): Promise<boolean> {
  const db = appContext().asyncDb;
  if (dbCapabilities().oneStatement) {
    const rows = await rawAll<{ requested: number | string }>(
      db,
      sql`with r as (${requestInsert(db, userId, at, now)}), d as (delete from ${sessions} where ${sessions.userId} in (select user_id from r) returning 1) select count(*) as requested from r`
    );
    return Number(rows[0]?.requested ?? 0) > 0;
  }
  return db.transaction(async (tx) => {
    const inserted = await rawAll<{ user_id: string }>(tx, requestInsert(tx, userId, at, now));
    if (inserted.length === 0) return false;
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    return true;
  });
}

export async function requestDeletion(
  userId: string,
  refuseLastRoleManager: () => Promise<boolean>
): Promise<{ requestedAt: number; purgeAt: number }> {
  if (await refuseLastRoleManager()) throw new LastRoleManagerError();
  const now = new Date();
  const at = Math.floor(now.getTime() / 1000);
  if (!(await recordRequest(userId, at, now))) {
    throw new SharedVehiclesError((await deletionPreview(userId, now)).sharedVehicles);
  }
  return { requestedAt: at, purgeAt: at + GRACE_SECONDS };
}

export async function cancelPendingDeletion(db: AppHandle, userId: string): Promise<boolean> {
  const rows = await rawAll<{ user_id: string }>(
    db,
    sql`${insertSelect(
      accountEvents,
      { id: createId(), userId, kind: CANCELLED, occurredAt: nowSeconds() },
      sql`where ${exists(pendingRequests(db, userId))}`
    )} returning ${sql.identifier(accountEvents.userId.name)}`
  );
  return rows.length > 0;
}

async function dueUserIds(cutoff: number): Promise<string[]> {
  const db = appContext().asyncDb;
  const rows = await db
    .selectDistinct({ userId: requests.userId })
    .from(requests)
    .where(
      and(
        eq(requests.kind, REQUESTED),
        lte(requests.occurredAt, cutoff),
        ne(requests.userId, DEMO_USER_ID),
        uncancelled(db)
      )
    );
  return rows.map((row) => row.userId);
}

async function purgeAccount(userId: string, cutoff: number, now: Date): Promise<boolean> {
  return keepingARoleManager(appContext().asyncDb, async (tx) => {
    const deleted = await tx
      .delete(users)
      .where(
        and(
          eq(users.id, userId),
          exists(pendingRequests(tx, users.id, cutoff)),
          notExists(sharedCarsOf(tx, userId, now))
        )
      )
      .returning({ id: users.id });
    return deleted.length > 0;
  });
}

export async function purgeDueAccountDeletions(now = new Date()): Promise<number> {
  const cutoff = Math.floor(now.getTime() / 1000) - GRACE_SECONDS;
  let purged = 0;
  for (const userId of await dueUserIds(cutoff)) {
    try {
      if (await purgeAccount(userId, cutoff, now)) purged++;
      else logger.warn('A requested account deletion is waiting on shared cars', { userId });
    } catch (error) {
      logger.warn('A requested account deletion was refused', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return purged;
}
