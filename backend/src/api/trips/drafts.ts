import { createId } from '@paralleldrive/cuid2';
import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import { aliasedColumns, decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { type TripDraft, tripCheckins, tripDrafts, trips } from '../../db/schema';
import { ConflictError } from '../../errors';
import { authoredBy } from '../../permissions/authorize';
import type { ReadableVehicle } from '../../utils/vehicle-access';
import { storedCoordinates, type WithStoredLocation } from '../location/point';
import type { TripPurpose } from './validation';

export interface DraftStart {
  vehicleId: string;
  ownerId: string;
  actorId: string;
  startOdometer: number;
  purpose: TripPurpose;
  driverId: string | null;
  note?: string;
  startLocation?: string;
  startLatE6?: number;
  startLngE6?: number;
  startedAt: Date;
  clientId?: string;
}

type NewDraft = WithStoredLocation<typeof tripDrafts.$inferInsert>;

export const TRIP_RUNNING_MESSAGE = 'A trip is already in progress on this vehicle';
export const TRIP_ENDED_MESSAGE = 'This trip has already ended';

export async function startDraft(db: AsyncHandle, start: DraftStart): Promise<TripDraft> {
  const values: NewDraft = {
    vehicleId: start.vehicleId,
    userId: start.ownerId,
    createdBy: start.ownerId === start.actorId ? null : start.actorId,
    startOdometer: start.startOdometer,
    purpose: start.purpose,
    driverId: start.driverId,
    note: start.note ?? null,
    startLocation: start.startLocation ?? null,
    startedAt: start.startedAt,
    clientId: start.clientId ?? null,
    ...storedCoordinates(start.actorId, {
      startLatE6: start.startLatE6,
      startLngE6: start.startLngE6,
    }),
  };
  const [id, fallbackId] = start.clientId
    ? [
        replayedDraftId(start.ownerId, start.actorId, start.clientId),
        replayedDraftId(start.ownerId, start.actorId, `${start.clientId}\nfallback`),
      ]
    : [createId(), createId()];
  const ids = [id, fallbackId];
  const takenElsewhere = sql`exists (select 1 from ${trips} where ${and(eq(trips.id, id), ne(trips.userId, start.ownerId))})`;
  const insert = insertSelect(
    tripDrafts,
    { ...values, id: sql`case when ${takenElsewhere} then ${fallbackId} else ${id} end` },
    sql`where not exists (select 1 from ${trips} where ${ownTrip(ids, start.ownerId)})`
  );
  const [row] = await rawAll<Record<string, unknown>>(
    db,
    sql`${insert} on conflict do nothing returning ${aliasedColumns(tripDrafts, 'd')}`
  );
  if (row) return decodeAliased<TripDraft>(tripDrafts, row, 'd');
  const running = await draftOnVehicle(db, start.vehicleId);
  const retried =
    running &&
    start.clientId !== undefined &&
    running.clientId === start.clientId &&
    authoredBy(running, start.actorId);
  if (retried) return running;
  if (start.clientId && !running && (await ownTripExists(db, ids, start.ownerId))) {
    throw new ConflictError(TRIP_ENDED_MESSAGE);
  }
  throw new ConflictError(TRIP_RUNNING_MESSAGE);
}

function ownTrip(ids: string[], ownerId: string) {
  return and(inArray(trips.id, ids), eq(trips.userId, ownerId));
}

async function ownTripExists(db: AsyncHandle, ids: string[], ownerId: string): Promise<boolean> {
  const rows = await db.select({ id: trips.id }).from(trips).where(ownTrip(ids, ownerId));
  return rows.length > 0;
}

function replayedDraftId(ownerId: string, actorId: string, clientId: string): string {
  const input =
    actorId === ownerId ? `${ownerId}\n${clientId}` : JSON.stringify([ownerId, actorId, clientId]);
  const digest = new Bun.CryptoHasher('sha256').update(input).digest('hex');
  return `d${digest.slice(0, 23)}`;
}

async function draftOnVehicle(db: AsyncHandle, vehicleId: string): Promise<TripDraft | null> {
  const [row] = await db.select().from(tripDrafts).where(eq(tripDrafts.vehicleId, vehicleId));
  return row ?? null;
}

export async function findDraft(
  db: AsyncHandle,
  id: string,
  vehicleId: string
): Promise<TripDraft | null> {
  const [row] = await db
    .select()
    .from(tripDrafts)
    .where(and(eq(tripDrafts.id, id), eq(tripDrafts.vehicleId, vehicleId)));
  return row ?? null;
}

export async function readableDrafts(
  db: AsyncHandle,
  readable: readonly Pick<ReadableVehicle, 'vehicleId' | 'ownerId'>[]
): Promise<TripDraft[]> {
  if (readable.length === 0) return [];
  return db
    .select()
    .from(tripDrafts)
    .where(
      or(
        ...readable.map((v) =>
          and(eq(tripDrafts.vehicleId, v.vehicleId), eq(tripDrafts.userId, v.ownerId))
        )
      )
    )
    .orderBy(desc(tripDrafts.startedAt), desc(tripDrafts.id));
}

export async function discardDraft(
  db: AsyncAppDatabase,
  id: string,
  vehicleId: string,
  actorId: string
): Promise<boolean> {
  const mine = and(
    eq(tripDrafts.id, id),
    eq(tripDrafts.vehicleId, vehicleId),
    or(eq(tripDrafts.userId, actorId), eq(tripDrafts.createdBy, actorId))
  );
  if (ACTIVE_DIALECT === 'pg') {
    const gone = sql.identifier('gone');
    const rows = await rawAll<{ id: string }>(
      db,
      sql`with ${gone} as (delete from ${tripDrafts} where ${mine} returning ${sql.identifier('id')}), dropped as (delete from ${tripCheckins} where ${tripCheckins.tripId} in (select id from ${gone}) returning 1) select id from ${gone}`
    );
    return rows.length > 0;
  }
  return db.transaction(async (tx) => {
    const removed = await tx.delete(tripDrafts).where(mine).returning({ id: tripDrafts.id });
    if (removed.length === 0) return false;
    await tx.delete(tripCheckins).where(eq(tripCheckins.tripId, id));
    return true;
  });
}
