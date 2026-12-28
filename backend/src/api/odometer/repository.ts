import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { repos } from '../../app-context';
import {
  aliasedColumns,
  decodeAliased,
  insertSelect,
  insertSelectFields,
  rawAll,
  sqlFalse,
} from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  carChangedHands,
  ownsCar,
  rowLock,
  vehicleLocks,
  writeUnderLocks,
} from '../../db/row-locks';
import type {
  NewOdometerEntry,
  OdometerEntry,
  PhotoRef,
  UserProvider,
  Vehicle,
} from '../../db/schema';
import { odometerEntries, photoRefs, photos, userProviders, vehicles } from '../../db/schema';
import { DatabaseError, NotFoundError, OdometerChangedError } from '../../errors';
import { logger } from '../../utils/logger';
import { BaseRepository } from '../../utils/repository';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import {
  assertOdometerInOrderLocked,
  belowInitialMileage,
  clearlyInOrder,
} from '../expenses/odometer-order';
import { nextUpdatedAt } from '../expenses/updated-at';
import type { OdometerCheck } from '../expenses/validation';
import type { WithStoredLocation } from '../location/point';
import { lockOwnedCar, ownedCarLocked } from '../vehicles/owned-car-lock';
import { localDayWindow } from './day-window';

export const ODOMETER_PHOTO_ENTITY = 'odometer_entry';

export const STALE_ENTRY = Symbol('stale odometer entry');

export interface EntryEdit {
  changes: Partial<WithStoredLocation<NewOdometerEntry>>;
  check: OdometerCheck | null;
}

export interface RemovedPhotos {
  photoIds: string[];
  refs: PhotoRef[];
  providers: UserProvider[];
}

const NO_PHOTOS: RemovedPhotos = { photoIds: [], refs: [], providers: [] };

function sameVersion(fresh: OdometerEntry, seen: OdometerEntry): boolean {
  return (
    fresh.odometer === seen.odometer &&
    fresh.recordedAt.getTime() === seen.recordedAt.getTime() &&
    fresh.updatedAt?.getTime() === seen.updatedAt?.getTime() &&
    fresh.driverId === seen.driverId
  );
}

function notBelowInitialMileage(check: OdometerCheck): SQL {
  return sql`not exists (select 1 from ${vehicles} where ${eq(vehicles.id, check.vehicleId)} and ${vehicles.initialMileage} > ${check.mileage})`;
}

function ownedEntryPhotos(entryIds: SQL, ownerId: string): SQL | undefined {
  return and(
    eq(photos.entityType, ODOMETER_PHOTO_ENTITY),
    sql`${photos.entityId} in (${entryIds})`,
    eq(photos.userId, ownerId)
  );
}

function photoRefsLeg(photoIds: SQLWrapper, ownerId: string): SQL {
  return sql`refs as (select ${photoIds}.photo_id, ${aliasedColumns(photoRefs, 'r')}, ${aliasedColumns(userProviders, 'p')} from ${photoIds} left join ${photoRefs} on ${photoRefs.photoId} = ${photoIds}.photo_id left join ${userProviders} on ${and(eq(userProviders.id, photoRefs.providerId), eq(userProviders.userId, ownerId))})`;
}

function removedPhotoLegs(entryIds: SQL, ownerId: string): SQL {
  const gone = sql.identifier('gone_photos');
  return sql`${gone} as (delete from ${photos} where ${ownedEntryPhotos(entryIds, ownerId)} returning ${photos.id} as photo_id),
      ${photoRefsLeg(gone, ownerId)}`;
}

function noLiveRefBesides(cleanedRefIds: string[]): SQL {
  return sql`'active' not in (select ${photoRefs.status} from ${photoRefs} where ${and(
    eq(photoRefs.photoId, photos.id),
    cleanedRefIds.length > 0 ? notInArray(photoRefs.id, cleanedRefIds) : undefined
  )}${rowLock('share')})`;
}

export function keptPhotoLegs(entryIds: SQL, ownerId: string): SQL {
  const kept = sql.identifier('entry_photos');
  return sql`${kept} as (select ${photos.id} as photo_id from ${photos} where ${ownedEntryPhotos(entryIds, ownerId)}),
      ${photoRefsLeg(kept, ownerId)}`;
}

export function removedPhotosOf(rows: Record<string, unknown>[]): RemovedPhotos {
  const photoIds = new Set<string>();
  const refs = new Map<string, PhotoRef>();
  const providers = new Map<string, UserProvider>();
  for (const row of rows) {
    if (row.photo_id != null) photoIds.add(String(row.photo_id));
    if (row.r0 != null) refs.set(String(row.r0), decodeAliased<PhotoRef>(photoRefs, row, 'r'));
    if (row.p0 != null) {
      providers.set(String(row.p0), decodeAliased<UserProvider>(userProviders, row, 'p'));
    }
  }
  return { photoIds: [...photoIds], refs: [...refs.values()], providers: [...providers.values()] };
}

interface OdometerHistoryEntry {
  odometer: number;
  recordedAt: Date;
  source: 'expense' | 'manual';
  sourceId: string;
  note: string | null;
  updatedAt?: Date;
}

interface OdometerHistoryResult {
  data: OdometerHistoryEntry[];
  totalCount: number;
}

export interface TripEntryDriver {
  tripId: string;
  vehicleId: string;
  userId: string;
  from: string | null;
  to: string | null;
}

export interface LinkedTripEntryKey {
  tripId: string;
  vehicleId: string;
  userId: string;
  odometer: number;
  recordedAt: Date;
  timeZone?: string;
}

export async function readingCheck(
  vehicleId: string,
  odometer: number,
  recordedAt: Date,
  timeZone: string | undefined,
  excludeId?: string,
  known?: Pick<Vehicle, 'initialMileage'>
): Promise<OdometerCheck> {
  const vehicle = known ?? (await repos().vehicles.findById(vehicleId));
  return {
    vehicleId,
    mileage: odometer,
    date: recordedAt,
    timeZone: timeZone ?? 'UTC',
    excludeId,
    initialMileage: vehicle?.initialMileage,
  };
}

export class OdometerRepository extends BaseRepository<OdometerEntry, NewOdometerEntry> {
  constructor(db: AppDb) {
    super(db, odometerEntries);
  }

  async createChecked(
    data: WithStoredLocation<NewOdometerEntry>,
    check: (tx: AppHandle) => Promise<void>
  ): Promise<OdometerEntry> {
    return this.db.transaction(async (tx) => {
      await check(tx);
      const [created] = await rawAll<Record<string, unknown>>(
        tx,
        sql`${insertSelect(odometerEntries, data, sql`where ${ownsCar(data.vehicleId, data.userId)}`)} on conflict do nothing returning ${aliasedColumns(odometerEntries, 'o')}`
      );
      if (created) return decodeAliased<OdometerEntry>(odometerEntries, created, 'o');
      const existing = data.clientId && (await this.findReplay(data.clientId, data.userId));
      if (!existing) throw carChangedHands();
      return existing;
    });
  }

  async findReplay(clientId: string, userId: string): Promise<OdometerEntry | null> {
    const [existing] = await this.db
      .select()
      .from(odometerEntries)
      .where(and(eq(odometerEntries.clientId, clientId), eq(odometerEntries.userId, userId)))
      .limit(1);
    return existing ?? null;
  }

  async createIfClearlyInOrder(
    data: WithStoredLocation<NewOdometerEntry>,
    check: OdometerCheck
  ): Promise<OdometerEntry | null> {
    if (belowInitialMileage(check)) return null;
    const inOrder = and(
      eq(vehicles.id, data.vehicleId),
      eq(vehicles.userId, data.userId),
      clearlyInOrder(check)
    );
    if (dbCapabilities().oneStatement) {
      const [row] = await writeUnderLocks<Record<string, unknown>>(
        this.db,
        vehicleLocks([data.vehicleId]),
        sql`${insertSelect(odometerEntries, data, sql`from ${vehicles} where ${inOrder}`)} on conflict do nothing returning ${aliasedColumns(odometerEntries, 'o')}`
      );
      return row ? decodeAliased<OdometerEntry>(odometerEntries, row, 'o') : null;
    }
    const [created] = await this.db
      .insert(odometerEntries)
      .select(
        (qb) =>
          qb
            .select(insertSelectFields(odometerEntries, data))
            .from(vehicles)
            .where(inOrder) as never
      )
      .onConflictDoNothing()
      .returning();
    return created ?? null;
  }

  async updateInOneStatement(
    seen: OdometerEntry,
    ownerId: string,
    edit: EntryEdit,
    expected?: Date
  ): Promise<OdometerEntry | null> {
    const { changes, check } = edit;
    if (!dbCapabilities().oneStatement || (check && belowInitialMileage(check))) return null;
    const update = this.db
      .update(odometerEntries)
      .set({ ...changes, updatedAt: nextUpdatedAt([seen.updatedAt]) })
      .where(
        and(
          this.ownedAsSeen(seen, ownerId),
          this.unchangedSince(expected),
          check ? and(clearlyInOrder(check), notBelowInitialMileage(check)) : undefined
        )
      )
      .getSQL();
    const [row] = await writeUnderLocks<Record<string, unknown>>(
      this.db,
      check ? vehicleLocks([check.vehicleId]) : [],
      sql`${update} returning ${aliasedColumns(odometerEntries, 'o')}`
    );
    return row ? decodeAliased<OdometerEntry>(odometerEntries, row, 'o') : null;
  }

  async updateLocked(
    seen: OdometerEntry,
    ownerId: string,
    edit: EntryEdit,
    expected?: Date
  ): Promise<OdometerEntry | typeof STALE_ENTRY> {
    return this.db.transaction(async (tx) => {
      const fresh = await this.lockedEntry(tx, seen, ownerId);
      if (expected && expected.getTime() !== fresh.entry.updatedAt?.getTime()) {
        throw new OdometerChangedError(fresh.entry.updatedAt);
      }
      if (!sameVersion(fresh.entry, seen)) return STALE_ENTRY;
      await assertOdometerInOrderLocked(
        tx,
        edit.check && { ...edit.check, initialMileage: fresh.initialMileage }
      );
      const [updated] = await tx
        .update(odometerEntries)
        .set({ ...edit.changes, updatedAt: nextUpdatedAt([seen.updatedAt]) })
        .where(eq(odometerEntries.id, seen.id))
        .returning();
      return updated as OdometerEntry;
    });
  }

  private async lockedEntry(
    tx: AppHandle,
    seen: OdometerEntry,
    ownerId: string
  ): Promise<{ entry: OdometerEntry; initialMileage: number | null }> {
    const { initialMileage } = await lockOwnedCar(tx, seen.vehicleId, ownerId);
    const [row] = await rawAll<Record<string, unknown>>(
      tx,
      sql`select ${aliasedColumns(odometerEntries, 'o')} from ${odometerEntries} where ${this.seenRow(seen, ownerId)}${rowLock('update')}`
    );
    if (!row) return this.throwMovedOrGone(tx, seen);
    return { entry: decodeAliased<OdometerEntry>(odometerEntries, row, 'o'), initialMileage };
  }

  private async throwMovedOrGone(tx: AppHandle, seen: OdometerEntry): Promise<never> {
    const [elsewhere] = await rawAll<{ id: string }>(
      tx,
      sql`select ${odometerEntries.id} as id from ${odometerEntries} where ${eq(odometerEntries.id, seen.id)}`
    );
    if (!elsewhere) throw new NotFoundError('Odometer entry');
    throw carChangedHands();
  }

  private ownedAsSeen(seen: OdometerEntry, ownerId: string): SQL | undefined {
    return and(
      this.onSeenCar(seen, ownerId),
      eq(odometerEntries.odometer, seen.odometer),
      eq(odometerEntries.recordedAt, seen.recordedAt),
      seen.updatedAt
        ? eq(odometerEntries.updatedAt, seen.updatedAt)
        : isNull(odometerEntries.updatedAt),
      seen.driverId === null
        ? isNull(odometerEntries.driverId)
        : eq(odometerEntries.driverId, seen.driverId)
    );
  }

  async deleteInOneStatement(
    seen: OdometerEntry,
    ownerId: string,
    expected?: Date
  ): Promise<RemovedPhotos | null> {
    if (!dbCapabilities().oneStatement) return null;
    const owned = and(this.onSeenCar(seen, ownerId), this.unchangedSince(expected));
    const rows = await rawAll<Record<string, unknown>>(
      this.db,
      sql`with gone as (delete from ${odometerEntries} where ${owned} returning ${odometerEntries.id} as entry_id),
      ${removedPhotoLegs(sql`select entry_id from gone`, ownerId)}
      select (select count(*) from gone) as deleted, refs.* from (select 1 as one) as info left join refs on true`
    );
    if (Number(rows[0]?.deleted ?? 0) === 0) return null;
    return removedPhotosOf(rows);
  }

  async deleteLocked(
    seen: OdometerEntry,
    ownerId: string,
    expected?: Date
  ): Promise<RemovedPhotos> {
    return this.db.transaction(async (tx) => {
      await lockOwnedCar(tx, seen.vehicleId, ownerId);
      const entryOnCar = sql`select ${odometerEntries.id} from ${odometerEntries} where ${this.seenRow(seen, ownerId)}`;
      const removed = await this.photosOfEntries(entryOnCar, ownerId);
      await this.deleteEntryPhotos(removed.photoIds, ownerId, seen.vehicleId);
      await this.deleteIfUnchanged(seen, ownerId, expected);
      return removed;
    });
  }

  private seenRow(seen: OdometerEntry, ownerId: string): SQL | undefined {
    return and(
      eq(odometerEntries.id, seen.id),
      eq(odometerEntries.vehicleId, seen.vehicleId),
      eq(odometerEntries.userId, ownerId)
    );
  }

  private onSeenCar(seen: OdometerEntry, ownerId: string): SQL | undefined {
    return and(this.seenRow(seen, ownerId), ownsCar(seen.vehicleId, ownerId));
  }

  async findEntryPhotos(entryIds: string[], ownerId: string): Promise<RemovedPhotos> {
    if (entryIds.length === 0) return NO_PHOTOS;
    const ids = sql.join(
      entryIds.map((id) => sql`${id}`),
      sql`, `
    );
    return this.photosOfEntries(ids, ownerId);
  }

  private async photosOfEntries(entryIds: SQL, ownerId: string): Promise<RemovedPhotos> {
    return removedPhotosOf(
      await rawAll<Record<string, unknown>>(
        this.db,
        sql`with ${keptPhotoLegs(entryIds, ownerId)} select * from refs`
      )
    );
  }

  async dropCleanedRefs(refIds: string[], ownerId: string, vehicleId: string): Promise<void> {
    if (refIds.length === 0) return;
    await this.db
      .delete(photoRefs)
      .where(
        and(
          ownedCarLocked(vehicleId, ownerId),
          inArray(photoRefs.id, refIds),
          sql`${photoRefs.photoId} in (select ${photos.id} from ${photos} where ${and(eq(photos.entityType, ODOMETER_PHOTO_ENTITY), eq(photos.userId, ownerId))})`
        )
      );
  }

  async deleteEntryPhotos(
    photoIds: string[],
    ownerId: string,
    vehicleId: string,
    cleanedRefIds?: string[]
  ): Promise<string[]> {
    if (photoIds.length === 0) return [];
    const deleted = await this.db
      .delete(photos)
      .where(
        and(
          ownedCarLocked(vehicleId, ownerId),
          inArray(photos.id, photoIds),
          eq(photos.entityType, ODOMETER_PHOTO_ENTITY),
          eq(photos.userId, ownerId),
          cleanedRefIds && noLiveRefBesides(cleanedRefIds)
        )
      )
      .returning({ id: photos.id });
    return deleted.map((row) => row.id);
  }

  async deleteIfUnchanged(seen: OdometerEntry, ownerId: string, expected?: Date): Promise<void> {
    const deleted = await this.db
      .delete(odometerEntries)
      .where(and(this.onSeenCar(seen, ownerId), this.unchangedSince(expected)))
      .returning({ id: odometerEntries.id });
    if (deleted.length === 0) await this.throwChangedOrGone(seen, ownerId);
  }

  private unchangedSince(expected: Date | undefined): SQL | undefined {
    return expected ? eq(odometerEntries.updatedAt, expected) : undefined;
  }

  private async throwChangedOrGone(seen: OdometerEntry, ownerId: string): Promise<never> {
    const [now] = await this.db
      .select({
        updatedAt: odometerEntries.updatedAt,
        userId: odometerEntries.userId,
        vehicleId: odometerEntries.vehicleId,
      })
      .from(odometerEntries)
      .where(eq(odometerEntries.id, seen.id));
    if (!now) throw new NotFoundError('Odometer entry');
    if (now.userId !== ownerId || now.vehicleId !== seen.vehicleId) throw carChangedHands();
    throw new OdometerChangedError(now.updatedAt);
  }

  async findIdsByVehicleId(vehicleId: string): Promise<string[]> {
    return this.findIdsByColumn(odometerEntries.vehicleId, vehicleId);
  }

  async createFromTrip(
    entry: {
      tripId: string;
      vehicleId: string;
      userId: string;
      odometer: number;
      recordedAt: Date;
      note?: string;
      timeZone?: string;
      createdBy?: string | null;
      driverId?: string | null;
    },
    db: AppHandle = this.db
  ): Promise<OdometerEntry | null> {
    const sameReading = this.sameReadingWhere(entry);
    const existing = await db
      .select({ id: odometerEntries.id })
      .from(odometerEntries)
      .where(sameReading)
      .then(firstRow);
    if (existing) {
      await db
        .update(odometerEntries)
        .set({ sourceTripId: entry.tripId })
        .where(
          and(
            sameReading,
            isNotNull(odometerEntries.sourceTripId),
            sql`NOT EXISTS (SELECT 1 FROM trips WHERE trips.id = ${odometerEntries.sourceTripId})`
          )
        );
      return null;
    }

    const [created] = await db
      .insert(odometerEntries)
      .values({
        vehicleId: entry.vehicleId,
        userId: entry.userId,
        createdBy: entry.createdBy ?? null,
        driverId: entry.driverId ?? null,
        odometer: entry.odometer,
        recordedAt: entry.recordedAt,
        note: entry.note ?? OdometerRepository.TRIP_PROVENANCE_NOTE,
        sourceTripId: entry.tripId,
      })
      .returning();
    return created ?? null;
  }

  tripEntryStatements(
    entry: LinkedTripEntryKey & {
      createdBy: string | null;
      driverId: string | null;
      note?: string;
    },
    created: SQL
  ): { link: SQL; insert: SQL } {
    const sameReading = this.sameReadingWhere(entry);
    const values = {
      vehicleId: entry.vehicleId,
      userId: entry.userId,
      createdBy: entry.createdBy,
      driverId: entry.driverId,
      odometer: entry.odometer,
      recordedAt: entry.recordedAt,
      note: entry.note ?? OdometerRepository.TRIP_PROVENANCE_NOTE,
      sourceTripId: entry.tripId,
    };
    return {
      link: sql`update ${odometerEntries} set ${sql.identifier(odometerEntries.sourceTripId.name)} = ${entry.tripId} where ${and(
        sameReading,
        isNotNull(odometerEntries.sourceTripId),
        sql`NOT EXISTS (SELECT 1 FROM trips WHERE trips.id = ${odometerEntries.sourceTripId})`,
        sql`exists (select 1 from ${created})`
      )}`,
      insert: insertSelect(
        odometerEntries,
        values,
        sql`from ${created} where not exists (select 1 from ${odometerEntries} where ${sameReading})`
      ),
    };
  }

  static readonly TRIP_PROVENANCE_NOTE = 'From trip';

  async deleteLinkedTripEntry(
    entry: LinkedTripEntryKey,
    db: AppHandle = this.db
  ): Promise<string[]> {
    const removed = await db
      .delete(odometerEntries)
      .where(this.linkedTripEntryWhere(entry))
      .returning({ id: odometerEntries.id });
    return removed.map((row) => row.id);
  }

  async setTripEntryDriver(driver: TripEntryDriver, db: AppHandle = this.db): Promise<void> {
    await db
      .update(odometerEntries)
      .set({ driverId: driver.to, updatedAt: new Date() })
      .where(this.tripEntryOfDriver(driver));
  }

  tripEntryDriverStatement(driver: TripEntryDriver, onlyIf: SQL): SQL {
    return this.db
      .update(odometerEntries)
      .set({ driverId: driver.to, updatedAt: new Date() })
      .where(and(this.tripEntryOfDriver(driver), onlyIf))
      .getSQL();
  }

  private tripEntryOfDriver(driver: TripEntryDriver) {
    return and(
      eq(odometerEntries.sourceTripId, driver.tripId),
      eq(odometerEntries.vehicleId, driver.vehicleId),
      eq(odometerEntries.userId, driver.userId),
      driver.from === null
        ? isNull(odometerEntries.driverId)
        : eq(odometerEntries.driverId, driver.from)
    );
  }

  deletedTripEntryStatements(
    entry: LinkedTripEntryKey,
    gone: SQL,
    other: SQL,
    keepEntry: boolean
  ): { handOver: SQL; remove: SQL } {
    const linked = this.linkedTripEntryWhere(entry);
    const tripGone = sql`exists (select 1 from ${gone})`;
    const otherExists = sql`exists (select 1 from ${other})`;
    return {
      handOver: this.db
        .update(odometerEntries)
        .set({ sourceTripId: sql`(select id from ${other})` })
        .where(and(linked, otherExists, tripGone))
        .getSQL(),
      remove: keepEntry
        ? sql`select null as entry_id where false`
        : sql`delete from ${odometerEntries} where ${and(linked, sql`not ${otherExists}`, tripGone)} returning ${odometerEntries.id} as entry_id`,
    };
  }

  async moveLinkedTripEntry(
    from: LinkedTripEntryKey,
    to: { odometer: number; recordedAt: Date },
    db: AppHandle = this.db
  ): Promise<string | null> {
    const linked = await db
      .select({ id: odometerEntries.id })
      .from(odometerEntries)
      .where(this.linkedTripEntryWhere(from));
    const [only] = linked;
    if (!only || linked.length !== 1) return null;
    const target = await db
      .select({ id: odometerEntries.id })
      .from(odometerEntries)
      .where(and(this.sameReadingWhere({ ...from, ...to }), ne(odometerEntries.id, only.id)))
      .then(firstRow);
    if (target) return null;
    await db
      .update(odometerEntries)
      .set({
        odometer: to.odometer,
        recordedAt: to.recordedAt,
        sourceTripId: from.tripId,
        updatedAt: new Date(),
      })
      .where(eq(odometerEntries.id, only.id));
    return only.id;
  }

  async handOverLinkedTripEntry(
    entry: LinkedTripEntryKey,
    toTripId: string,
    db: AppHandle = this.db
  ): Promise<void> {
    await db
      .update(odometerEntries)
      .set({ sourceTripId: toTripId })
      .where(this.linkedTripEntryWhere(entry));
  }

  private sameReadingWhere(entry: LinkedTripEntryKey) {
    const { dayStart, nextDay } = localDayWindow(entry.recordedAt, entry.timeZone);
    return and(
      eq(odometerEntries.vehicleId, entry.vehicleId),
      eq(odometerEntries.userId, entry.userId),
      eq(odometerEntries.odometer, entry.odometer),
      gte(odometerEntries.recordedAt, dayStart),
      lt(odometerEntries.recordedAt, nextDay)
    );
  }

  private linkedTripEntryWhere(entry: LinkedTripEntryKey) {
    const { dayStart, nextDay } = localDayWindow(entry.recordedAt, entry.timeZone);
    return and(
      eq(odometerEntries.vehicleId, entry.vehicleId),
      eq(odometerEntries.userId, entry.userId),
      or(
        eq(odometerEntries.sourceTripId, entry.tripId),
        and(
          isNull(odometerEntries.sourceTripId),
          eq(odometerEntries.odometer, entry.odometer),
          eq(odometerEntries.note, OdometerRepository.TRIP_PROVENANCE_NOTE),
          gte(odometerEntries.recordedAt, dayStart),
          lt(odometerEntries.recordedAt, nextDay)
        )
      )
    );
  }

  // Every raw-SQL leg must keep the user_id predicate or rows leak across users.
  private vehicleScope(vehicleId: string, userId: string): ReturnType<typeof sql> {
    return sql`vehicle_id = ${vehicleId} AND user_id = ${userId}`;
  }

  async findByVehicleIdPaginated(
    vehicleId: string,
    userId: string,
    limit: number,
    offset: number
  ): Promise<{ data: OdometerEntry[]; totalCount: number }> {
    const where = and(eq(odometerEntries.vehicleId, vehicleId), eq(odometerEntries.userId, userId));

    const data = await this.db
      .select()
      .from(odometerEntries)
      .where(where)
      .orderBy(desc(odometerEntries.recordedAt))
      .limit(limit)
      .offset(offset);

    const [result] = await this.db.select({ count: count() }).from(odometerEntries).where(where);

    return { data, totalCount: result?.count ?? 0 };
  }

  async getHistory(
    vehicleId: string,
    userId: string,
    options?: {
      limit?: number;
      offset?: number;
      hideFinancials?: boolean;
      includeExpenses?: boolean;
    }
  ): Promise<OdometerHistoryResult> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const financials = options?.hideFinancials ? sql`AND ${hiddenFinancialsScope()}` : sql``;
    const visibleExpenses =
      options?.includeExpenses === false ? sql`AND ${sqlFalse()}` : financials;

    try {
      const rows = await rawAll<{
        odometer: number;
        recorded_at: number;
        source: string;
        source_id: string;
        note: string | null;
        updated_at: number | null;
      }>(
        this.db,
        sql`
        SELECT mileage AS odometer, date AS recorded_at, 'expense' AS source, id AS source_id, NULL AS note, NULL AS updated_at
        FROM expenses WHERE ${this.vehicleScope(vehicleId, userId)} AND mileage IS NOT NULL ${visibleExpenses}
        UNION ALL
        SELECT odometer, recorded_at, 'manual' AS source, id AS source_id, note, updated_at
        FROM odometer_entries WHERE ${this.vehicleScope(vehicleId, userId)}
        ORDER BY recorded_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `
      );

      const [countResult] = await rawAll<{ total: number }>(
        this.db,
        sql`
        SELECT (
          (SELECT COUNT(*) FROM expenses WHERE ${this.vehicleScope(vehicleId, userId)} AND mileage IS NOT NULL ${visibleExpenses}) +
          (SELECT COUNT(*) FROM odometer_entries WHERE ${this.vehicleScope(vehicleId, userId)})
        ) AS total
      `
      );

      const totalCount = Number(countResult?.total ?? 0);

      const data: OdometerHistoryEntry[] = rows.map((row) => ({
        odometer: Number(row.odometer),
        recordedAt: new Date(Number(row.recorded_at) * 1000),
        source: row.source as 'expense' | 'manual',
        sourceId: row.source_id,
        note: row.note,
        ...(row.updated_at != null && {
          updatedAt: new Date(Number(row.updated_at) * 1000),
        }),
      }));

      return { data, totalCount };
    } catch (error) {
      logger.error('Failed to get odometer history', {
        vehicleId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to get odometer history', error);
    }
  }

  async getCurrentOdometer(vehicleId: string, userId: string): Promise<number | null> {
    try {
      const [row] = await rawAll<{ current: number | null }>(
        this.db,
        sql`
        SELECT MAX(odometer) AS current FROM (
          SELECT mileage AS odometer FROM expenses
            WHERE ${this.vehicleScope(vehicleId, userId)} AND mileage IS NOT NULL
          UNION ALL
          SELECT odometer FROM odometer_entries WHERE ${this.vehicleScope(vehicleId, userId)}
        ) AS readings
      `
      );

      return row?.current == null ? null : Number(row.current);
    } catch (error) {
      logger.error('Failed to get current odometer', {
        vehicleId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to get current odometer', error);
    }
  }
}
