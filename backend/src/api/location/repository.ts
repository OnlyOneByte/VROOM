import { and, eq, isNotNull, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { expenses, odometerEntries, trips } from '../../db/schema';

export interface DeletedLocations {
  expenses: number;
  odometer: number;
  trips: number;
}

const NO_POINT = { latE6: null, lngE6: null, locPrecision: null };
const NO_TRIP_POINTS = {
  startLatE6: null,
  startLngE6: null,
  endLatE6: null,
  endLngE6: null,
  locPrecision: null,
};

type Located = typeof expenses | typeof odometerEntries | typeof trips;

function ownOrAuthored(table: Located, userId: string): SQL | undefined {
  return or(eq(table.userId, userId), eq(table.createdBy, userId));
}

function anySet(columns: SQLiteColumn[]): SQL | undefined {
  return or(...columns.map((column) => isNotNull(column)));
}

function laterThan(column: SQLiteColumn, now: number): SQL {
  return sql`case when coalesce(${column}, 0) + 1 > ${now} then coalesce(${column}, 0) + 1 else ${now} end`;
}

function clearing(db: AsyncHandle, userId: string, labels: boolean) {
  const now = Math.floor(Date.now() / 1000);
  const label = labels ? { location: null } : {};
  const tripLabels = labels ? { startLocation: null, endLocation: null } : {};
  const entryColumns = (table: typeof expenses | typeof odometerEntries) =>
    labels ? [table.latE6, table.location] : [table.latE6];
  const tripColumns = labels
    ? [trips.startLatE6, trips.endLatE6, trips.startLocation, trips.endLocation]
    : [trips.startLatE6, trips.endLatE6];
  return {
    expenses: db
      .update(expenses)
      .set({ ...NO_POINT, ...label, updatedAt: laterThan(expenses.updatedAt, now) })
      .where(and(ownOrAuthored(expenses, userId), anySet(entryColumns(expenses))))
      .returning({ id: expenses.id }),
    odometer: db
      .update(odometerEntries)
      .set({ ...NO_POINT, ...label, updatedAt: laterThan(odometerEntries.updatedAt, now) })
      .where(and(ownOrAuthored(odometerEntries, userId), anySet(entryColumns(odometerEntries))))
      .returning({ id: odometerEntries.id }),
    trips: db
      .update(trips)
      .set({ ...NO_TRIP_POINTS, ...tripLabels, updatedAt: laterThan(trips.updatedAt, now) })
      .where(and(ownOrAuthored(trips, userId), anySet(tripColumns)))
      .returning({ id: trips.id }),
  };
}

export async function deleteLocations(
  db: AsyncAppDatabase,
  userId: string,
  labels: boolean
): Promise<DeletedLocations> {
  if (ACTIVE_DIALECT === 'pg') {
    const run = clearing(db, userId, labels);
    const [row] = await rawAll<Record<keyof DeletedLocations, unknown>>(
      db,
      sql`with e as (${run.expenses.getSQL()}), o as (${run.odometer.getSQL()}), t as (${run.trips.getSQL()}) select (select count(*) from e) as expenses, (select count(*) from o) as odometer, (select count(*) from t) as trips`
    );
    return {
      expenses: Number(row?.expenses ?? 0),
      odometer: Number(row?.odometer ?? 0),
      trips: Number(row?.trips ?? 0),
    };
  }
  return db.transaction(async (tx) => {
    const run = clearing(tx, userId, labels);
    return {
      expenses: (await run.expenses).length,
      odometer: (await run.odometer).length,
      trips: (await run.trips).length,
    };
  });
}
