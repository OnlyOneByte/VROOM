import { and, asc, count, desc, eq, gt, gte, lt, ne, or, type SQL, sql } from 'drizzle-orm';
import { sqlFalse } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import type { AppDb, AppHandle } from '../../db/handle';
import type { NewTrip, Trip } from '../../db/schema';
import { trips, vehicles } from '../../db/schema';
import { DEFAULT_UNIT_PREFERENCES, type DistanceUnit, parseUnitPreferences } from '../../types';
import { BaseRepository } from '../../utils/repository';
import type { ReadableVehicle } from '../../utils/vehicle-access';
import { localDayWindow } from '../odometer/day-window';

export function tripDistance(trip: Pick<Trip, 'startOdometer' | 'endOdometer'>): number {
  return Math.max(0, trip.endOdometer - trip.startOdometer);
}

function readableTripsScope(readable: readonly ReadableVehicle[]): SQL {
  if (readable.length === 0) return sqlFalse();
  return or(
    ...readable.map((v) => and(eq(trips.vehicleId, v.vehicleId), eq(trips.userId, v.ownerId)))
  ) as SQL;
}

export interface TripSpan {
  vehicleId: string;
  userId: string;
  start: number;
  end: number;
  excludeTripId?: string;
}

export function overlapping(span: TripSpan): SQL | undefined {
  return and(
    eq(trips.vehicleId, span.vehicleId),
    eq(trips.userId, span.userId),
    lt(trips.startOdometer, trips.endOdometer),
    lt(trips.startOdometer, span.end),
    gt(trips.endOdometer, span.start),
    span.excludeTripId ? ne(trips.id, span.excludeTripId) : undefined
  );
}

export interface OdometerKeyArgs {
  excludeTripId: string;
  vehicleId: string;
  userId: string;
  endOdometer: number;
  tripDate: Date;
  timeZone?: string;
}

function atOdometerKey(args: OdometerKeyArgs): SQL | undefined {
  const { dayStart, nextDay } = localDayWindow(args.tripDate, args.timeZone);
  return and(
    eq(trips.userId, args.userId),
    eq(trips.vehicleId, args.vehicleId),
    eq(trips.endOdometer, args.endOdometer),
    ne(trips.id, args.excludeTripId),
    gte(trips.tripDate, dayStart),
    lt(trips.tripDate, nextDay)
  );
}

export function otherAtOdometerKeyQuery(args: OdometerKeyArgs): SQL {
  return sql`select ${trips.id} as id from ${trips} where ${atOdometerKey(args)} order by ${trips.createdAt} asc, ${trips.id} asc limit 1`;
}

export interface TripTotal {
  vehicleId: string;
  purpose: string;
  trips: number;
  distance: number;
  distanceUnit: DistanceUnit;
}

interface TripFilters {
  vehicleId?: string;
  purpose?: string;
}

export class TripRepository extends BaseRepository<Trip, NewTrip> {
  constructor(db: AppDb) {
    super(db, trips);
  }

  async findById(id: string): Promise<Trip | null> {
    const [row] = await this.db.select().from(trips).where(eq(trips.id, id)).limit(1);
    return row ?? null;
  }

  async findByIdAndUserId(id: string, userId: string): Promise<Trip | null> {
    const [row] = await this.db
      .select()
      .from(trips)
      .where(and(eq(trips.id, id), eq(trips.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  async findOverlapping(span: TripSpan, db: AppHandle = this.db): Promise<Trip | null> {
    return db
      .select()
      .from(trips)
      .where(overlapping(span))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // Odometer dedup key: do not remove the linked odometer entry while this returns > 0.
  async findOtherAtOdometerKey(args: OdometerKeyArgs, db: AppHandle): Promise<string | null> {
    const result = await db
      .select({ id: trips.id })
      .from(trips)
      .where(atOdometerKey(args))
      .orderBy(asc(trips.createdAt), asc(trips.id))
      .then(firstRow);
    return result?.id ?? null;
  }

  async findByUserId(userId: string, filters?: TripFilters): Promise<Trip[]> {
    const conditions = [eq(trips.userId, userId)];
    if (filters?.vehicleId) conditions.push(eq(trips.vehicleId, filters.vehicleId));
    if (filters?.purpose) conditions.push(eq(trips.purpose, filters.purpose));
    return this.db
      .select()
      .from(trips)
      .where(and(...conditions))
      .orderBy(desc(trips.tripDate), desc(trips.createdAt), desc(trips.id));
  }

  totalsReadable(readable: readonly ReadableVehicle[]): Promise<TripTotal[]> {
    return this.totals(readableTripsScope(readable));
  }

  totalsByVehicle(vehicleId: string, userId: string): Promise<TripTotal[]> {
    return this.totals(and(eq(trips.vehicleId, vehicleId), eq(trips.userId, userId)) as SQL);
  }

  private async totals(scope: SQL): Promise<TripTotal[]> {
    const rows = await this.db
      .select({
        vehicleId: trips.vehicleId,
        purpose: trips.purpose,
        unitPreferences: vehicles.unitPreferences,
        trips: count(),
        distance: sql<number>`coalesce(sum(case when ${trips.endOdometer} > ${trips.startOdometer} then ${trips.endOdometer} - ${trips.startOdometer} else 0 end), 0)`,
      })
      .from(trips)
      .innerJoin(vehicles, eq(vehicles.id, trips.vehicleId))
      .where(scope)
      .groupBy(trips.vehicleId, trips.purpose, vehicles.id);
    return rows.map((row) => ({
      vehicleId: row.vehicleId,
      purpose: row.purpose,
      trips: Number(row.trips),
      distance: Number(row.distance),
      distanceUnit: (parseUnitPreferences(row.unitPreferences) ?? DEFAULT_UNIT_PREFERENCES)
        .distanceUnit,
    }));
  }

  async findReadablePaginated(
    readable: readonly ReadableVehicle[],
    limit: number,
    offset: number,
    purpose?: string
  ): Promise<{ data: Trip[]; totalCount: number }> {
    const where = and(
      readableTripsScope(readable),
      purpose ? eq(trips.purpose, purpose) : undefined
    );
    return this.pageWithTotal(where, limit, offset);
  }

  private async pageWithTotal(
    where: SQL | undefined,
    limit: number,
    offset: number
  ): Promise<{ data: Trip[]; totalCount: number }> {
    const rows = await this.db
      .select({ trip: trips, total: sql<number>`count(*) over ()` })
      .from(trips)
      .where(where)
      .orderBy(desc(trips.tripDate), desc(trips.createdAt), desc(trips.id))
      .limit(limit)
      .offset(offset);
    const first = rows[0];
    if (first) return { data: rows.map((row) => row.trip), totalCount: Number(first.total) };
    if (offset === 0) return { data: [], totalCount: 0 };
    const [result] = await this.db.select({ count: count() }).from(trips).where(where);
    return { data: [], totalCount: result?.count ?? 0 };
  }

  async findByUserIdPaginated(
    userId: string,
    limit: number,
    offset: number,
    filters?: TripFilters
  ): Promise<{ data: Trip[]; totalCount: number }> {
    const conditions = [eq(trips.userId, userId)];
    if (filters?.vehicleId) conditions.push(eq(trips.vehicleId, filters.vehicleId));
    if (filters?.purpose) conditions.push(eq(trips.purpose, filters.purpose));
    return this.pageWithTotal(and(...conditions), limit, offset);
  }
}
