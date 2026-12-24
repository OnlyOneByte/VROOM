import { createId } from '@paralleldrive/cuid2';
import { and, type Column, eq, isNull, type SQL, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { aliasedColumns, decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  carChangedHands,
  lockVehicles,
  ownsCar,
  rowLock,
  vehicleLocks,
  writeUnderLocks,
} from '../../db/row-locks';
import {
  type Trip,
  tripCheckins,
  tripDrafts,
  trips,
  type Vehicle,
  vehicles,
} from '../../db/schema';
import type { LocationPrecision } from '../../db/types';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { logger } from '../../utils/logger';
import { requireVehicleOwner } from '../../utils/vehicle-access';
import {
  assertOdometerInOrderLocked,
  belowInitialMileage,
  clearlyInOrder,
} from '../expenses/odometer-order';
import type { OdometerCheck } from '../expenses/validation';
import {
  type StoredCoordinates,
  splitCoordinates,
  storedCoordinates,
  TRIP_POINT_KEYS,
} from '../location/point';
import {
  keptPhotoLegs,
  type LinkedTripEntryKey,
  type RemovedPhotos,
  readingCheck,
  removedPhotosOf,
} from '../odometer/repository';
import { tryDeleteStoredPhotoObjects } from '../photos/photo-service';
import { hasMileageTracking } from '../reminders/repository';
import { reminderTriggerService } from '../reminders/trigger-service';
import { lockOwnedCar } from '../vehicles/owned-car-lock';
import { type OdometerKeyArgs, otherAtOdometerKeyQuery, overlapping } from './repository';
import type { createTripSchema, updateTripSchema } from './validation';

export type CreateTripInput = z.infer<typeof createTripSchema>;
type TripPointKey = (typeof TRIP_POINT_KEYS)[number];
export type UpdateTripInput = Omit<z.infer<typeof updateTripSchema>, 'timeZone' | TripPointKey> &
  StoredCoordinates<TripPointKey>;

const PHOTO_CLEANUP_ATTEMPTS = 3;

class PhotosLeftInStorage extends Error {
  constructor(readonly left: EntryRemoval) {
    super(`${left.photos?.photoIds.length ?? 0} entry photos are still stored`);
  }
}

async function refsAddedSince(
  removed: EntryRemoval,
  photoIds: string[],
  ownerId: string,
  cleaned: Set<string>
): Promise<RemovedPhotos> {
  if (photoIds.length === 0) return { photoIds: [], refs: [], providers: [] };
  const wanted = new Set(photoIds);
  const fresh = await repos().odometer.findEntryPhotos(removed.entryIds, ownerId);
  return {
    photoIds: fresh.photoIds.filter((id) => wanted.has(id)),
    refs: fresh.refs.filter((ref) => wanted.has(ref.photoId) && !cleaned.has(ref.id)),
    providers: fresh.providers,
  };
}

function storedByOwner(found: RemovedPhotos): RemovedPhotos['refs'] {
  const own = new Set(found.providers.map((provider) => provider.id));
  return found.refs.filter((ref) => own.has(ref.providerId));
}

async function removeEntryPhotos(
  removed: EntryRemoval,
  ownerId: string,
  vehicleId: string
): Promise<void> {
  const found =
    removed.photos ?? (await repos().odometer.findEntryPhotos(removed.entryIds, ownerId));
  if (found.photoIds.length === 0) return;
  const failed = await tryDeleteStoredPhotoObjects(storedByOwner(found), ownerId, found.providers);
  const failedIds = new Set(failed.map((ref) => ref.id));
  const cleaned = new Set(removed.cleanedRefIds);
  for (const ref of found.refs) {
    if (ref.status === 'active' && !failedIds.has(ref.id)) cleaned.add(ref.id);
  }
  const kept = new Set(failed.map((ref) => ref.photoId));
  const candidates = found.photoIds.filter((id) => !kept.has(id));
  const deleted = new Set(
    await repos().odometer.deleteEntryPhotos(candidates, ownerId, vehicleId, [...cleaned])
  );
  const changed = candidates.filter((id) => !deleted.has(id));
  if (failed.length === 0 && changed.length === 0) return;
  await repos().odometer.dropCleanedRefs([...cleaned], ownerId, vehicleId);
  const added = await refsAddedSince(removed, changed, ownerId, cleaned);
  throw new PhotosLeftInStorage({
    entryIds: removed.entryIds,
    cleanedRefIds: [...cleaned],
    photos: {
      photoIds: [...kept, ...added.photoIds],
      refs: [...failed, ...added.refs],
      providers: [...found.providers, ...added.providers],
    },
  });
}

async function deleteEntryPhotosWithRetry(
  removed: EntryRemoval,
  userId: string,
  context: { tripId: string; vehicleId: string }
): Promise<void> {
  let pending = removed;
  for (let attempt = 1; attempt <= PHOTO_CLEANUP_ATTEMPTS; attempt++) {
    try {
      await removeEntryPhotos(pending, userId, context.vehicleId);
      return;
    } catch (error) {
      if (error instanceof PhotosLeftInStorage) pending = error.left;
      if (attempt === PHOTO_CLEANUP_ATTEMPTS) {
        logger.warn('Photos left on a deleted odometer entry: trip photo cleanup gave up', {
          ...context,
          odometerEntryIds: removed.entryIds,
          attempts: attempt,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      await Bun.sleep(50 * attempt);
    }
  }
}

async function assertNoOverlap(
  tx: AppHandle,
  span: { vehicleId: string; userId: string; start: number; end: number; excludeTripId?: string }
): Promise<void> {
  if (span.start === span.end) return;
  const other = await repos().trips.findOverlapping(span, tx);
  if (other) {
    throw new ValidationError(
      `This trip overlaps another trip on this vehicle (${other.startOdometer} to ${other.endOdometer})`
    );
  }
}

type EntryRemoval = { entryIds: string[]; photos?: RemovedPhotos; cleanedRefIds?: string[] };

// Logged, not thrown: a 500 after the write would invite a duplicate retry.
async function afterOdometerChange(
  userId: string,
  trip: { tripId: string; vehicleId: string },
  removed: EntryRemoval,
  action: 'create' | 'edit' | 'delete',
  timeZone: string | undefined,
  recheck = true
): Promise<void> {
  try {
    if (removed.entryIds.length > 0) await deleteEntryPhotosWithRetry(removed, userId, trip);
    if (recheck) {
      await reminderTriggerService.recheckMileageReminders(userId, trip.vehicleId, timeZone);
    }
  } catch (error) {
    logger.error(`Trip ${action}: mileage reminder recheck failed after the change was committed`, {
      ...trip,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export interface EndedDraft {
  id: string;
  startedAt: Date;
  endedAt: Date;
  gpsDistanceM: number | null;
  locPrecision: LocationPrecision | null;
  clientId: string | null;
}

export async function createTrip(
  userId: string,
  data: CreateTripInput,
  createdBy: string | null = null,
  db: AppDb = appContext().asyncDb,
  ownCar?: Vehicle,
  draft?: EndedDraft
): Promise<Trip> {
  if (!ownCar) await requireVehicleOwner(data.vehicleId, userId);
  const check = await readingCheck(
    data.vehicleId,
    data.endOdometer,
    data.tripDate,
    data.timeZone,
    undefined,
    ownCar
  );
  const fast = await oneStatementTrip.create(db, userId, data, createdBy, check, draft);
  const trip =
    fast?.trip ?? (await createTripInTransaction(db, userId, data, createdBy, check, draft));

  await afterOdometerChange(
    userId,
    { tripId: trip.id, vehicleId: trip.vehicleId },
    { entryIds: [] },
    'create',
    data.timeZone,
    fast?.recheck ?? true
  );
  return trip;
}

async function createTripInOneStatement(
  db: AppDb,
  userId: string,
  data: CreateTripInput,
  createdBy: string | null,
  check: OdometerCheck,
  draft?: EndedDraft
): Promise<{ trip: Trip; recheck: boolean } | null> {
  if (!dbCapabilities().oneStatement || belowInitialMileage(check)) return null;
  const tripId = draft?.id ?? createId();
  const span = {
    vehicleId: data.vehicleId,
    userId,
    start: data.startOdometer,
    end: data.endOdometer,
  };
  const noOverlap =
    span.start === span.end
      ? undefined
      : sql`not exists (select 1 from ${trips} where ${overlapping(span)})`;
  const draftOpen = draft
    ? sql`exists (select 1 from ${tripDrafts} where ${eq(tripDrafts.id, draft.id)})`
    : undefined;
  const insertTrip = insertSelect(
    trips,
    { ...tripValues(userId, data, createdBy, draft), id: tripId },
    sql`from ${vehicles} where ${and(eq(vehicles.id, data.vehicleId), eq(vehicles.userId, userId), clearlyInOrder(check), noOverlap, draftOpen)}`
  );
  const created = sql`${sql.identifier('created_trip')}`;
  const entry = repos().odometer.tripEntryStatements(
    {
      tripId,
      vehicleId: data.vehicleId,
      userId,
      odometer: data.endOdometer,
      recordedAt: data.tripDate,
      timeZone: data.timeZone,
      driverId: data.driverId ?? null,
      createdBy,
    },
    created
  );
  const ended = draft
    ? sql`, ended_draft as (delete from ${tripDrafts} where ${eq(tripDrafts.id, draft.id)} and exists (select 1 from ${created}) returning 1)`
    : sql``;
  const rows = await writeUnderLocks<Record<string, unknown>>(
    db,
    vehicleLocks([data.vehicleId]),
    sql`with ${created} as (${insertTrip} returning ${aliasedColumns(trips, 't')}), linked_entry as (${entry.link} returning 1), new_entry as (${entry.insert} returning 1)${ended} select *, ${hasMileageTracking(userId)} as ${sql.identifier('recheck')} from ${created}`
  );
  const row = rows[0];
  if (!row) return null;
  const { recheck, ...columns } = row;
  return { trip: decodeAliased<Trip>(trips, columns, 't'), recheck: Boolean(recheck) };
}

export const STALE_TRIP = Symbol('stale trip');

function asSeen(existing: Trip, ownerId: string): SQL | undefined {
  return and(
    eq(trips.id, existing.id),
    eq(trips.vehicleId, existing.vehicleId),
    eq(trips.userId, ownerId),
    ownsCar(existing.vehicleId, ownerId),
    eq(trips.startOdometer, existing.startOdometer),
    eq(trips.endOdometer, existing.endOdometer),
    eq(trips.tripDate, existing.tripDate),
    existing.driverId === null ? isNull(trips.driverId) : eq(trips.driverId, existing.driverId)
  );
}

function sameTrip(fresh: Trip, seen: Trip): boolean {
  return (
    fresh.startOdometer === seen.startOdometer &&
    fresh.endOdometer === seen.endOdometer &&
    fresh.tripDate.getTime() === seen.tripDate.getTime() &&
    fresh.driverId === seen.driverId
  );
}

function driverChanged(existing: Trip, data: UpdateTripInput): boolean {
  return data.driverId !== undefined && data.driverId !== existing.driverId;
}

async function updateTripInOneStatement(
  db: AppDb,
  ownerId: string,
  existing: Trip,
  data: UpdateTripInput,
  span: { start: number; end: number } | null
): Promise<Trip | null> {
  if (!dbCapabilities().oneStatement) return null;
  const { id, vehicleId } = existing;
  const noOverlap =
    span && span.start !== span.end
      ? sql`not exists (select 1 from ${trips} where ${overlapping({ vehicleId, userId: ownerId, ...span, excludeTripId: id })})`
      : undefined;
  const update = db
    .update(trips)
    .set({ ...data, updatedAt: new Date() })
    .where(and(asSeen(existing, ownerId), unchangedSince(existing), noOverlap))
    .getSQL();
  const updated = sql`${sql.identifier('updated_trip')}`;
  const withDriver = driverChanged(existing, data);
  const driverLeg = withDriver
    ? sql`, entry_driver as (${repos().odometer.tripEntryDriverStatement(
        {
          tripId: id,
          vehicleId,
          userId: ownerId,
          from: existing.driverId,
          to: data.driverId ?? null,
        },
        sql`exists (select 1 from ${updated})`
      )} returning 1)`
    : sql``;
  const [row] = await writeUnderLocks<Record<string, unknown>>(
    db,
    span || withDriver ? vehicleLocks([vehicleId]) : [],
    sql`with ${updated} as (${update} returning ${aliasedColumns(trips, 't')})${driverLeg} select * from ${updated}`
  );
  return row ? decodeAliased<Trip>(trips, row, 't') : null;
}

interface DeletedTrip {
  removedEntryIds: string[];
  photos?: RemovedPhotos;
  handedOver: boolean;
}

async function deleteTripInOneStatement(
  db: AppDb,
  existing: Trip,
  key: LinkedTripEntryKey,
  keepOdometer: boolean
): Promise<DeletedTrip | null> {
  if (!dbCapabilities().oneStatement) return null;
  const { userId } = key;
  const gone = sql`${sql.identifier('gone_trip')}`;
  const other = sql`${sql.identifier('other_trip')}`;
  const entry = repos().odometer.deletedTripEntryStatements(key, gone, other, keepOdometer);
  const rows = await writeUnderLocks<Record<string, unknown>>(
    db,
    vehicleLocks([key.vehicleId]),
    sql`with ${gone} as (delete from ${trips} where ${asSeen(existing, userId)} returning ${trips.id} as trip_id),
    gone_checkins as (delete from ${tripCheckins} where ${checkinsOf(key)} and exists (select 1 from ${gone}) returning 1),
    ${other} as (${otherAtOdometerKeyQuery(otherAtKeyOf(key))}),
    handed_entry as (${entry.handOver} returning 1),
    removed_entries as (${entry.remove}),
    ${keptPhotoLegs(sql`select entry_id from removed_entries`, userId)}
    select (select count(*) from ${gone}) as deleted, exists (select 1 from ${other}) as handed_over, removed_entries.entry_id, refs.* from (select 1 as one) as info left join removed_entries on true left join refs on true`
  );
  const first = rows[0];
  if (!first || Number(first.deleted) === 0) return null;
  const removed = new Set(
    rows.flatMap((row) => (row.entry_id == null ? [] : [String(row.entry_id)]))
  );
  return {
    removedEntryIds: [...removed],
    photos: removedPhotosOf(rows),
    handedOver: Boolean(first.handed_over),
  };
}

function checkinsOf(key: LinkedTripEntryKey): SQL | undefined {
  return and(
    eq(tripCheckins.tripId, key.tripId),
    eq(tripCheckins.vehicleId, key.vehicleId),
    eq(tripCheckins.userId, key.userId)
  );
}

function otherAtKeyOf(key: LinkedTripEntryKey): OdometerKeyArgs {
  return {
    excludeTripId: key.tripId,
    vehicleId: key.vehicleId,
    userId: key.userId,
    endOdometer: key.odometer,
    tripDate: key.recordedAt,
    timeZone: key.timeZone,
  };
}

export const oneStatementTrip = {
  create: createTripInOneStatement,
  update: updateTripInOneStatement,
  delete: deleteTripInOneStatement,
};

function tripValues(
  userId: string,
  data: CreateTripInput,
  createdBy: string | null,
  draft?: EndedDraft
) {
  const { coordinates } = splitCoordinates(data, TRIP_POINT_KEYS);
  return {
    ...storedCoordinates(createdBy ?? userId, coordinates, draft?.locPrecision),
    ...(draft && {
      startedAt: draft.startedAt,
      endedAt: draft.endedAt,
      gpsDistanceM: draft.gpsDistanceM,
      clientId: draft.clientId,
    }),
    vehicleId: data.vehicleId,
    userId,
    startOdometer: data.startOdometer,
    endOdometer: data.endOdometer,
    purpose: data.purpose,
    tripDate: data.tripDate,
    startLocation: data.startLocation ?? null,
    endLocation: data.endLocation ?? null,
    note: data.note ?? null,
    driverId: data.driverId ?? null,
    createdBy,
  };
}

async function createTripInTransaction(
  db: AppDb,
  userId: string,
  data: CreateTripInput,
  createdBy: string | null,
  check: OdometerCheck,
  draft?: EndedDraft
): Promise<Trip> {
  return db.transaction(async (tx) => {
    await lockVehicles(tx, [data.vehicleId]);
    await assertOdometerInOrderLocked(tx, check);
    await assertNoOverlap(tx, {
      vehicleId: data.vehicleId,
      userId,
      start: data.startOdometer,
      end: data.endOdometer,
    });
    if (draft) {
      const ended = await tx
        .delete(tripDrafts)
        .where(eq(tripDrafts.id, draft.id))
        .returning({ id: tripDrafts.id });
      if (ended.length === 0) throw new NotFoundError('Trip in progress');
    }
    const values = {
      ...tripValues(userId, data, createdBy, draft),
      ...(draft && { id: draft.id }),
    };
    const [row] = await rawAll<Record<string, unknown>>(
      tx,
      sql`${insertSelect(trips, values, sql`where ${ownsCar(data.vehicleId, userId)}`)} returning ${aliasedColumns(trips, 't')}`
    );
    if (!row) throw carChangedHands();
    const created = decodeAliased<Trip>(trips, row, 't');
    await repos().odometer.createFromTrip(
      {
        tripId: created.id,
        vehicleId: data.vehicleId,
        userId,
        odometer: data.endOdometer,
        recordedAt: data.tripDate,
        timeZone: data.timeZone,
        driverId: data.driverId ?? null,
        createdBy,
      },
      tx
    );
    return created;
  });
}

export async function updateTrip(
  ownerId: string,
  existing: Trip,
  data: UpdateTripInput,
  timeZone: string | undefined,
  db: AppDb = appContext().asyncDb
): Promise<Trip> {
  const saved = await saveTripEdit(ownerId, existing, data, timeZone, db);
  if (saved === STALE_TRIP) throw tripChangedWhileSaving();
  return saved;
}

export function tripChangedWhileSaving(): ConflictError {
  return new ConflictError('This trip changed while saving. Reload and try again.');
}

export async function saveTripEdit(
  ownerId: string,
  existing: Trip,
  data: UpdateTripInput,
  timeZone: string | undefined,
  db: AppDb = appContext().asyncDb
): Promise<Trip | typeof STALE_TRIP> {
  const { start, end } = mergedSpan(existing, data);
  const resync = resyncs(existing, data);
  const spanChanged = start !== existing.startOdometer || end !== existing.endOdometer;
  const fast =
    resync || end < start
      ? null
      : await oneStatementTrip.update(
          db,
          ownerId,
          existing,
          data,
          spanChanged ? { start, end } : null
        );
  if (fast) return fast;
  const { id, vehicleId } = existing;
  const saved = await db.transaction(async (tx) => {
    const car = await lockOwnedCar(tx, vehicleId, ownerId);
    const fresh = await lockedTrip(tx, existing, ownerId);
    if (!sameTrip(fresh, existing)) return STALE_TRIP;
    assertOrderedSpan(start, end);
    if (spanChanged) {
      await assertNoOverlap(tx, { vehicleId, userId: ownerId, start, end, excludeTripId: id });
    }
    const tripDate = data.tripDate ?? existing.tripDate;
    const check = resync
      ? await readingCheck(vehicleId, end, tripDate, timeZone, undefined, car)
      : null;
    const [row] = await tx
      .update(trips)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(trips.id, id),
          eq(trips.vehicleId, vehicleId),
          eq(trips.userId, ownerId),
          unchangedSince(existing)
        )
      )
      .returning();
    if (!row) return STALE_TRIP;
    const removedEntryIds = resync
      ? await resyncLinkedEntry(tx, row, {
          userId: ownerId,
          existing,
          end,
          tripDate,
          timeZone,
          check,
        })
      : [];
    if (driverChanged(existing, data)) {
      await repos().odometer.setTripEntryDriver(
        { tripId: id, vehicleId, userId: ownerId, from: existing.driverId, to: row.driverId },
        tx
      );
    }
    return { updated: row, removedEntryIds };
  });
  if (saved === STALE_TRIP) return saved;

  if (resync) {
    await afterOdometerChange(
      ownerId,
      { tripId: id, vehicleId },
      { entryIds: saved.removedEntryIds },
      'edit',
      timeZone
    );
  }
  return saved.updated;
}

function mergedSpan(existing: Trip, data: UpdateTripInput): { start: number; end: number } {
  return {
    start: data.startOdometer ?? existing.startOdometer,
    end: data.endOdometer ?? existing.endOdometer,
  };
}

function assertOrderedSpan(start: number, end: number): void {
  // The schema refine sees both odometers only when the body sends both, so check the merged pair here.
  if (end < start) {
    throw new ValidationError('endOdometer must be greater than or equal to startOdometer');
  }
}

function resyncs(existing: Trip, data: UpdateTripInput): boolean {
  const endChanged = data.endOdometer !== undefined && data.endOdometer !== existing.endOdometer;
  const dateChanged =
    data.tripDate !== undefined && data.tripDate.getTime() !== existing.tripDate.getTime();
  return endChanged || dateChanged;
}

async function lockedTrip(tx: AppHandle, seen: Trip, ownerId: string): Promise<Trip> {
  const onSeenCar = and(
    eq(trips.id, seen.id),
    eq(trips.vehicleId, seen.vehicleId),
    eq(trips.userId, ownerId)
  );
  const [row] = await rawAll<Record<string, unknown>>(
    tx,
    sql`select ${aliasedColumns(trips, 't')} from ${trips} where ${onSeenCar}${rowLock('update')}`
  );
  if (row) return decodeAliased<Trip>(trips, row, 't');
  const [elsewhere] = await rawAll<{ id: string }>(
    tx,
    sql`select ${trips.id} as id from ${trips} where ${and(eq(trips.id, seen.id), eq(trips.userId, ownerId))}`
  );
  if (!elsewhere) throw new NotFoundError('Trip');
  throw carChangedHands();
}

function sameOrBothNull<T>(column: Column, value: T | null): SQL {
  return value === null ? isNull(column) : eq(column, value);
}

function unchangedSince(existing: Trip): SQL | undefined {
  return and(
    eq(trips.startOdometer, existing.startOdometer),
    eq(trips.endOdometer, existing.endOdometer),
    eq(trips.purpose, existing.purpose),
    eq(trips.tripDate, existing.tripDate),
    sameOrBothNull(trips.startLocation, existing.startLocation),
    sameOrBothNull(trips.endLocation, existing.endLocation),
    sameOrBothNull(trips.note, existing.note),
    sameOrBothNull(trips.driverId, existing.driverId),
    sameOrBothNull(trips.updatedAt, existing.updatedAt)
  );
}

interface ResyncArgs {
  userId: string;
  existing: Trip;
  end: number;
  tripDate: Date;
  timeZone: string | undefined;
  check: Awaited<ReturnType<typeof readingCheck>> | null;
}

async function resyncLinkedEntry(
  tx: AppHandle,
  row: Trip,
  { userId, existing, end, tripDate, timeZone, check }: ResyncArgs
): Promise<string[]> {
  const { id, vehicleId } = existing;
  const otherAtOld = await repos().trips.findOtherAtOdometerKey(
    {
      excludeTripId: id,
      vehicleId,
      userId,
      endOdometer: existing.endOdometer,
      tripDate: existing.tripDate,
      timeZone,
    },
    tx
  );
  const oldKey = {
    tripId: id,
    vehicleId,
    userId,
    odometer: existing.endOdometer,
    recordedAt: existing.tripDate,
    timeZone,
  };
  const movedId = otherAtOld
    ? null
    : await repos().odometer.moveLinkedTripEntry(
        oldKey,
        { odometer: end, recordedAt: tripDate },
        tx
      );
  if (movedId) {
    await assertOdometerInOrderLocked(tx, check && { ...check, excludeId: movedId });
    return [];
  }
  let removed: string[] = [];
  if (otherAtOld) await repos().odometer.handOverLinkedTripEntry(oldKey, otherAtOld, tx);
  else removed = await repos().odometer.deleteLinkedTripEntry(oldKey, tx);
  await assertOdometerInOrderLocked(tx, check);
  await repos().odometer.createFromTrip(
    {
      tripId: id,
      vehicleId,
      userId,
      odometer: end,
      recordedAt: tripDate,
      timeZone,
      driverId: row.driverId,
      createdBy: existing.createdBy,
    },
    tx
  );
  return removed;
}

export async function deleteTrip(
  ownerId: string,
  existing: Trip,
  options: { keepOdometer: boolean; timeZone: string | undefined },
  db: AppDb = appContext().asyncDb
): Promise<void> {
  const { id, vehicleId } = existing;
  const key = linkedEntryKey(existing, ownerId, options.timeZone);

  const fast = await oneStatementTrip.delete(db, existing, key, options.keepOdometer);
  const { removedEntryIds, photos, handedOver } =
    fast ?? (await deleteTripInTransaction(db, existing, ownerId, options));

  if (!handedOver && !options.keepOdometer) {
    await afterOdometerChange(
      ownerId,
      { tripId: id, vehicleId },
      { entryIds: removedEntryIds, photos },
      'delete',
      options.timeZone
    );
  }
}

function linkedEntryKey(
  trip: Pick<Trip, 'id' | 'vehicleId' | 'endOdometer' | 'tripDate'>,
  ownerId: string,
  timeZone: string | undefined
): LinkedTripEntryKey {
  return {
    tripId: trip.id,
    vehicleId: trip.vehicleId,
    userId: ownerId,
    odometer: trip.endOdometer,
    recordedAt: trip.tripDate,
    timeZone,
  };
}

function deleteTripInTransaction(
  db: AppDb,
  existing: Trip,
  ownerId: string,
  options: { keepOdometer: boolean; timeZone: string | undefined }
): Promise<DeletedTrip> {
  const { id, vehicleId } = existing;
  return db.transaction(async (tx) => {
    await lockOwnedCar(tx, vehicleId, ownerId);
    const [row] = await tx
      .delete(trips)
      .where(
        and(
          eq(trips.id, id),
          eq(trips.vehicleId, vehicleId),
          eq(trips.userId, ownerId),
          ownsCar(vehicleId, ownerId)
        )
      )
      .returning();
    if (!row) throw new NotFoundError('Trip');
    const key = linkedEntryKey(row, ownerId, options.timeZone);
    await tx.delete(tripCheckins).where(checkinsOf(key));
    const other = await repos().trips.findOtherAtOdometerKey(otherAtKeyOf(key), tx);
    if (other) {
      await repos().odometer.handOverLinkedTripEntry(key, other, tx);
      return { removedEntryIds: [], handedOver: true };
    }
    return {
      removedEntryIds: options.keepOdometer
        ? []
        : await repos().odometer.deleteLinkedTripEntry(key, tx),
      handedOver: false,
    };
  });
}
