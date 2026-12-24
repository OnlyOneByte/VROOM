import { createId } from '@paralleldrive/cuid2';
import { and, eq, isNull, sql } from 'drizzle-orm';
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
import { readingCheck } from '../odometer/repository';
import { deletePhotosForEntities } from '../photos/photo-service';
import { hasMileageTracking } from '../reminders/repository';
import { reminderTriggerService } from '../reminders/trigger-service';
import { overlapping } from './repository';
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

export const oneStatementTrip = { create: createTripInOneStatement };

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
  const check = resync ? await readingCheck(vehicleId, end, tripDate, timeZone) : null;
  const spanChanged = start !== existing.startOdometer || end !== existing.endOdometer;
  const { updated, removedEntryIds } = await db.transaction(async (tx) => {
    if (spanChanged || resync) await lockVehicles(tx, [vehicleId]);
    if (spanChanged) {
      await assertNoOverlap(tx, { vehicleId, userId, start, end, excludeTripId: id });
    }
    const [row] = await tx
      .update(trips)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(trips.id, id),
          eq(trips.userId, userId),
          eq(trips.startOdometer, existing.startOdometer),
          eq(trips.endOdometer, existing.endOdometer),
          eq(trips.tripDate, existing.tripDate),
          existing.driverId === null
            ? isNull(trips.driverId)
            : eq(trips.driverId, existing.driverId)
        )
      )
      .returning();
    if (!row) await refuseChangedTrip(tx, id, userId);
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

async function refuseChangedTrip(tx: AppHandle, id: string, userId: string): Promise<never> {
  const [still] = await tx
    .select({ id: trips.id })
    .from(trips)
    .where(and(eq(trips.id, id), eq(trips.userId, userId)));
  if (still) throw new ConflictError('This trip changed in the meantime. Reload and try again');
  throw new NotFoundError('Trip');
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

  const { removedEntryIds, handedOver } = await db.transaction(async (tx) => {
    await lockVehicles(tx, [vehicleId]);
    const [row] = await tx
      .delete(trips)
      .where(and(eq(trips.id, id), eq(trips.userId, userId)))
      .returning({ id: trips.id });
    if (!row) throw new NotFoundError('Trip');
    await tx.delete(tripCheckins).where(eq(tripCheckins.tripId, id));
    const other = await repos().trips.findOtherAtOdometerKey(
      {
        excludeTripId: id,
        vehicleId,
        userId,
        endOdometer: existing.endOdometer,
        tripDate: existing.tripDate,
        timeZone: options.timeZone,
      },
      tx
    );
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

  if (!handedOver && !options.keepOdometer) {
    await afterOdometerChange(
      userId,
      { tripId: id, vehicleId },
      removedEntryIds,
      'delete',
      options.timeZone
    );
  }
}
