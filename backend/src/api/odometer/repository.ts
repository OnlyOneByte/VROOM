import {
  and,
  count,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  type SQL,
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
import { carChangedHands, ownsCar, vehicleLocks, writeUnderLocks } from '../../db/row-locks';
import type { NewOdometerEntry, OdometerEntry, PhotoRef, Vehicle } from '../../db/schema';
import { odometerEntries, photoRefs, photos, vehicles } from '../../db/schema';
import { DatabaseError, NotFoundError, OdometerChangedError } from '../../errors';
import { logger } from '../../utils/logger';
import { BaseRepository } from '../../utils/repository';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import { belowInitialMileage, clearlyInOrder } from '../expenses/repository';
import { nextUpdatedAt } from '../expenses/updated-at';
import type { OdometerCheck } from '../expenses/validation';
import type { WithStoredLocation } from '../location/point';
import { localDayWindow } from './day-window';

export const ODOMETER_PHOTO_ENTITY = 'odometer_entry';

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

  async updateChecked(
    id: string,
    data: Partial<WithStoredLocation<NewOdometerEntry>>,
    check: (tx: AppHandle) => Promise<void>,
    version: { seen: Date | null; expected?: Date | undefined } = { seen: null }
  ): Promise<OdometerEntry> {
    return this.db.transaction(async (tx) => {
      await check(tx);
      const [updated] = await tx
        .update(odometerEntries)
        .set({ ...data, updatedAt: nextUpdatedAt([version.seen]) })
        .where(and(eq(odometerEntries.id, id), this.unchangedSince(version.expected)))
        .returning();
      if (!updated) await this.throwChangedOrGone(id, tx);
      return updated as OdometerEntry;
    });
  }

  async updateInOneStatement(
    id: string,
    data: Partial<WithStoredLocation<NewOdometerEntry>>,
    check: OdometerCheck | null,
    version: { seen: Date | null; expected?: Date | undefined; recheck: SQL }
  ): Promise<{ entry: OdometerEntry; recheck: boolean } | null> {
    if (!dbCapabilities().oneStatement || (check && belowInitialMileage(check))) return null;
    const update = this.db
      .update(odometerEntries)
      .set({ ...data, updatedAt: nextUpdatedAt([version.seen]) })
      .where(
        and(
          eq(odometerEntries.id, id),
          this.unchangedSince(version.expected),
          check ? clearlyInOrder(check) : undefined
        )
      )
      .getSQL();
    const [row] = await writeUnderLocks<Record<string, unknown>>(
      this.db,
      check ? vehicleLocks([check.vehicleId]) : [],
      sql`${update} returning ${aliasedColumns(odometerEntries, 'o')}, ${version.recheck} as ${sql.identifier('recheck')}`
    );
    if (!row) return null;
    return {
      entry: decodeAliased<OdometerEntry>(odometerEntries, row, 'o'),
      recheck: Boolean(row.recheck),
    };
  }

  async deleteInOneStatement(id: string, expected?: Date): Promise<PhotoRef[] | null> {
    if (!dbCapabilities().oneStatement) return null;
    const rows = await rawAll<Record<string, unknown>>(
      this.db,
      sql`with gone as (delete from ${odometerEntries} where ${and(eq(odometerEntries.id, id), this.unchangedSince(expected))} returning ${odometerEntries.id} as entry_id),
      gone_photos as (delete from ${photos} where ${eq(photos.entityType, ODOMETER_PHOTO_ENTITY)} and ${photos.entityId} in (select entry_id from gone) returning ${photos.id} as photo_id),
      refs as (select ${aliasedColumns(photoRefs, 'r')} from ${photoRefs} where ${photoRefs.photoId} in (select photo_id from gone_photos))
      select (select count(*) from gone) as deleted, refs.* from (select 1 as one) as info left join refs on true`
    );
    if (Number(rows[0]?.deleted ?? 0) === 0) return null;
    return rows
      .filter((row) => row.r0 != null)
      .map((row) => decodeAliased<PhotoRef>(photoRefs, row, 'r'));
  }

  async deleteIfUnchanged(id: string, expected?: Date): Promise<void> {
    const deleted = await this.db
      .delete(odometerEntries)
      .where(and(eq(odometerEntries.id, id), this.unchangedSince(expected)))
      .returning({ id: odometerEntries.id });
    if (deleted.length === 0) await this.throwChangedOrGone(id);
  }

  private unchangedSince(expected: Date | undefined): SQL | undefined {
    return expected ? eq(odometerEntries.updatedAt, expected) : undefined;
  }

  private async throwChangedOrGone(id: string, db: AppHandle = this.db): Promise<never> {
    const [now] = await db
      .select({ updatedAt: odometerEntries.updatedAt })
      .from(odometerEntries)
      .where(eq(odometerEntries.id, id));
    if (!now) throw new NotFoundError('Odometer entry');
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

  async setTripEntryDriver(
    tripId: string,
    userId: string,
    fromDriverId: string | null,
    toDriverId: string | null,
    db: AppHandle = this.db
  ): Promise<void> {
    await db
      .update(odometerEntries)
      .set({ driverId: toDriverId, updatedAt: new Date() })
      .where(this.tripEntryOfDriver(tripId, userId, fromDriverId));
  }

  tripEntryDriverStatement(
    driver: { tripId: string; userId: string; from: string | null; to: string | null },
    onlyIf: SQL
  ): SQL {
    return this.db
      .update(odometerEntries)
      .set({ driverId: driver.to, updatedAt: new Date() })
      .where(and(this.tripEntryOfDriver(driver.tripId, driver.userId, driver.from), onlyIf))
      .getSQL();
  }

  private tripEntryOfDriver(tripId: string, userId: string, fromDriverId: string | null) {
    return and(
      eq(odometerEntries.sourceTripId, tripId),
      eq(odometerEntries.userId, userId),
      fromDriverId === null
        ? isNull(odometerEntries.driverId)
        : eq(odometerEntries.driverId, fromDriverId)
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
