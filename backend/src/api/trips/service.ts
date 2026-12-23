import { createId } from '@paralleldrive/cuid2';
import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { aliasedColumns, decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  carChangedHands,
  lockVehicles,
  ownsCar,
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
import { NotFoundError, ValidationError } from '../../errors';
import { logger } from '../../utils/logger';
import { requireVehicleOwner } from '../../utils/vehicle-access';
import {
  assertOdometerInOrderLocked,
  belowInitialMileage,
  clearlyInOrder,
} from '../expenses/repository';
import type { OdometerCheck } from '../expenses/validation';
import {
  type StoredCoordinates,
  splitCoordinates,
  storedCoordinates,
  TRIP_POINT_KEYS,
} from '../location/point';
import { type LinkedTripEntryKey, readingCheck } from '../odometer/repository';
import { deletePhotosForEntities } from '../photos/photo-service';
import { hasMileageTracking } from '../reminders/repository';
import { reminderTriggerService } from '../reminders/trigger-service';
import { type OdometerKeyArgs, otherAtOdometerKeyQuery, overlapping } from './repository';
import type { createTripSchema, updateTripSchema } from './validation';

export type CreateTripInput = z.infer<typeof createTripSchema>;
type TripPointKey = (typeof TRIP_POINT_KEYS)[number];
export type UpdateTripInput = Omit<z.infer<typeof updateTripSchema>, 'timeZone' | TripPointKey> &
  StoredCoordinates<TripPointKey>;

const PHOTO_CLEANUP_ATTEMPTS = 3;

async function deleteEntryPhotosWithRetry(
  entryIds: string[],
  userId: string,
  context: { tripId: string; vehicleId: string }
): Promise<void> {
  for (let attempt = 1; attempt <= PHOTO_CLEANUP_ATTEMPTS; attempt++) {
    try {
      await deletePhotosForEntities('odometer_entry', entryIds, userId);
      return;
    } catch (error) {
      if (attempt === PHOTO_CLEANUP_ATTEMPTS) {
        logger.warn('Photos left on a deleted odometer entry: trip photo cleanup gave up', {
          ...context,
          odometerEntryIds: entryIds,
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

// Logged, not thrown: a 500 after the write would invite a duplicate retry.
async function afterOdometerChange(
  userId: string,
  trip: { tripId: string; vehicleId: string },
  removedEntryIds: string[],
  action: 'create' | 'edit' | 'delete',
  timeZone: string | undefined,
  recheck = true
): Promise<void> {
  try {
    if (removedEntryIds.length > 0) {
      await deleteEntryPhotosWithRetry(removedEntryIds, userId, trip);
    }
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
    [],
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

async function updateTripInOneStatement(
  db: AppDb,
  userId: string,
  existing: Trip,
  data: UpdateTripInput,
  span: { start: number; end: number } | null
): Promise<Trip | null> {
  if (!dbCapabilities().oneStatement) return null;
  const { id, vehicleId } = existing;
  const noOverlap =
    span && span.start !== span.end
      ? sql`not exists (select 1 from ${trips} where ${overlapping({ vehicleId, userId, ...span, excludeTripId: id })})`
      : undefined;
  const update = db
    .update(trips)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(trips.id, id), eq(trips.userId, userId), noOverlap))
    .getSQL();
  const updated = sql`${sql.identifier('updated_trip')}`;
  const driverLeg =
    data.driverId !== undefined && data.driverId !== existing.driverId
      ? sql`, entry_driver as (${repos().odometer.tripEntryDriverStatement(
          { tripId: id, userId, from: existing.driverId, to: data.driverId },
          sql`exists (select 1 from ${updated})`
        )} returning 1)`
      : sql``;
  const [row] = await writeUnderLocks<Record<string, unknown>>(
    db,
    span ? vehicleLocks([vehicleId]) : [],
    sql`with ${updated} as (${update} returning ${aliasedColumns(trips, 't')})${driverLeg} select * from ${updated}`
  );
  return row ? decodeAliased<Trip>(trips, row, 't') : null;
}

interface DeletedTrip {
  removedEntryIds: string[];
  handedOver: boolean;
  recheck?: boolean;
}

async function deleteTripInOneStatement(
  db: AppDb,
  key: LinkedTripEntryKey,
  otherAtKey: OdometerKeyArgs,
  keepOdometer: boolean
): Promise<DeletedTrip | null> {
  if (!dbCapabilities().oneStatement) return null;
  const { tripId: id, userId } = key;
  const gone = sql`${sql.identifier('gone_trip')}`;
  const other = sql`${sql.identifier('other_trip')}`;
  const entry = repos().odometer.deletedTripEntryStatements(key, gone, other, keepOdometer);
  const rows = await writeUnderLocks<Record<string, unknown>>(
    db,
    vehicleLocks([key.vehicleId]),
    sql`with ${gone} as (delete from ${trips} where ${and(eq(trips.id, id), eq(trips.userId, userId))} returning ${trips.id} as trip_id),
    gone_checkins as (delete from ${tripCheckins} where ${eq(tripCheckins.tripId, id)} and exists (select 1 from ${gone}) returning 1),
    ${other} as (${otherAtOdometerKeyQuery(otherAtKey)}),
    handed_entry as (${entry.handOver} returning 1),
    removed_entries as (${entry.remove})
    select (select count(*) from ${gone}) as deleted, exists (select 1 from ${other}) as handed_over, ${hasMileageTracking(userId)} as recheck, removed_entries.entry_id from (select 1 as one) as info left join removed_entries on true`
  );
  const first = rows[0];
  if (!first || Number(first.deleted) === 0) return null;
  return {
    removedEntryIds: rows.flatMap((row) => (row.entry_id == null ? [] : [String(row.entry_id)])),
    handedOver: Boolean(first.handed_over),
    recheck: Boolean(first.recheck),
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
  userId: string,
  existing: Trip,
  data: UpdateTripInput,
  timeZone: string | undefined,
  db: AppDb = appContext().asyncDb
): Promise<Trip> {
  // The schema refine sees both odometers only when the body sends both, so check the merged pair here.
  const start = data.startOdometer ?? existing.startOdometer;
  const end = data.endOdometer ?? existing.endOdometer;
  if (end < start) {
    throw new ValidationError('endOdometer must be greater than or equal to startOdometer');
  }

  const endChanged = data.endOdometer !== undefined && data.endOdometer !== existing.endOdometer;
  const dateChanged =
    data.tripDate !== undefined && data.tripDate.getTime() !== existing.tripDate.getTime();
  const resync = endChanged || dateChanged;
  const tripDate = data.tripDate ?? existing.tripDate;
  const { id, vehicleId } = existing;
  const spanChanged = start !== existing.startOdometer || end !== existing.endOdometer;
  const fast = resync
    ? null
    : await oneStatementTrip.update(
        db,
        userId,
        existing,
        data,
        spanChanged ? { start, end } : null
      );
  if (fast) return fast;
  const check = resync ? await readingCheck(vehicleId, end, tripDate, timeZone) : null;
  const { updated, removedEntryIds } = await db.transaction(async (tx) => {
    if (spanChanged || resync) await lockVehicles(tx, [vehicleId]);
    if (spanChanged) {
      await assertNoOverlap(tx, { vehicleId, userId, start, end, excludeTripId: id });
    }
    const [row] = await tx
      .update(trips)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(trips.id, id), eq(trips.userId, userId)))
      .returning();
    if (!row) throw new NotFoundError('Trip');
    const removedEntryIds = resync
      ? await resyncLinkedEntry(tx, row, { userId, existing, end, tripDate, timeZone, check })
      : [];
    if (data.driverId !== undefined && data.driverId !== existing.driverId) {
      await repos().odometer.setTripEntryDriver(id, userId, existing.driverId, row.driverId, tx);
    }
    return { updated: row, removedEntryIds };
  });

  if (resync) {
    await afterOdometerChange(userId, { tripId: id, vehicleId }, removedEntryIds, 'edit', timeZone);
  }
  return updated;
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
  userId: string,
  existing: Trip,
  options: { keepOdometer: boolean; timeZone: string | undefined },
  db: AppDb = appContext().asyncDb
): Promise<void> {
  const { id, vehicleId } = existing;
  const key = {
    tripId: id,
    vehicleId,
    userId,
    odometer: existing.endOdometer,
    recordedAt: existing.tripDate,
    timeZone: options.timeZone,
  };

  const otherAtKey = {
    excludeTripId: id,
    vehicleId,
    userId,
    endOdometer: existing.endOdometer,
    tripDate: existing.tripDate,
    timeZone: options.timeZone,
  };

  const fast = await oneStatementTrip.delete(db, key, otherAtKey, options.keepOdometer);
  const { removedEntryIds, handedOver, recheck } =
    fast ?? (await deleteTripInTransaction(db, key, otherAtKey, options.keepOdometer));

  if (!handedOver && !options.keepOdometer) {
    await afterOdometerChange(
      userId,
      { tripId: id, vehicleId },
      removedEntryIds,
      'delete',
      options.timeZone,
      recheck ?? true
    );
  }
}

function deleteTripInTransaction(
  db: AppDb,
  key: LinkedTripEntryKey,
  otherAtKey: OdometerKeyArgs,
  keepOdometer: boolean
): Promise<DeletedTrip> {
  const { tripId: id, vehicleId, userId } = key;
  return db.transaction(async (tx) => {
    await lockVehicles(tx, [vehicleId]);
    const [row] = await tx
      .delete(trips)
      .where(and(eq(trips.id, id), eq(trips.userId, userId)))
      .returning({ id: trips.id });
    if (!row) throw new NotFoundError('Trip');
    await tx.delete(tripCheckins).where(eq(tripCheckins.tripId, id));
    const other = await repos().trips.findOtherAtOdometerKey(otherAtKey, tx);
    if (other) {
      await repos().odometer.handOverLinkedTripEntry(key, other, tx);
      return { removedEntryIds: [], handedOver: true };
    }
    return {
      removedEntryIds: keepOdometer ? [] : await repos().odometer.deleteLinkedTripEntry(key, tx),
      handedOver: false,
    };
  });
}
