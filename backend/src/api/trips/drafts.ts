import { and, desc, eq, or } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { type TripDraft, tripDrafts } from '../../db/schema';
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
  const [created] = await db
    .insert(tripDrafts)
    .values(values as typeof tripDrafts.$inferInsert)
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const running = await draftOnVehicle(db, start.vehicleId);
  const retried =
    running &&
    start.clientId !== undefined &&
    running.clientId === start.clientId &&
    authoredBy(running, start.actorId);
  if (retried) return running;
  throw new ConflictError(TRIP_RUNNING_MESSAGE);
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
  db: AsyncHandle,
  id: string,
  vehicleId: string,
  actorId: string
): Promise<boolean> {
  const removed = await db
    .delete(tripDrafts)
    .where(
      and(
        eq(tripDrafts.id, id),
        eq(tripDrafts.vehicleId, vehicleId),
        or(eq(tripDrafts.userId, actorId), eq(tripDrafts.createdBy, actorId))
      )
    )
    .returning({ id: tripDrafts.id });
  return removed.length > 0;
}
