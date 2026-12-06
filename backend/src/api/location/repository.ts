import { and, between, eq, gte, isNotNull, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { expenses, odometerEntries, trips, userPreferences } from '../../db/schema';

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

function addedBy(table: Located, userId: string): SQL | undefined {
  return or(eq(table.createdBy, userId), and(eq(table.userId, userId), isNull(table.createdBy)));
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

export interface PlaceSuggestion {
  label: string;
  distanceM: number;
  uses: number;
}

const PLACE_RADIUS_M = 150;
const PLACE_LIMIT = 5;
const PLACE_ROWS = 200;
const METRES_PER_DEGREE = 111_320;
const EARTH_RADIUS_M = 6_371_000;

type LabelledPoint = { table: Located; label: SQLiteColumn; lat: SQLiteColumn; lng: SQLiteColumn };

const LABELLED_POINTS: LabelledPoint[] = [
  { table: expenses, label: expenses.location, lat: expenses.latE6, lng: expenses.lngE6 },
  {
    table: odometerEntries,
    label: odometerEntries.location,
    lat: odometerEntries.latE6,
    lng: odometerEntries.lngE6,
  },
  { table: trips, label: trips.startLocation, lat: trips.startLatE6, lng: trips.startLngE6 },
  { table: trips, label: trips.endLocation, lat: trips.endLatE6, lng: trips.endLngE6 },
];

function metresBetween(latE6: number, lngE6: number, otherLatE6: number, otherLngE6: number) {
  const rad = (e6: number) => (e6 / 1_000_000) * (Math.PI / 180);
  const dLat = rad(otherLatE6 - latE6);
  const dLng = rad(otherLngE6 - lngE6);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(latE6)) * Math.cos(rad(otherLatE6)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

const FULL_TURN_E6 = 360_000_000;
const HALF_TURN_E6 = 180_000_000;

function lngWithin(lng: SQLiteColumn, lngE6: number, span: number): SQL | undefined {
  const low = lngE6 - span;
  const high = lngE6 + span;
  if (low < -HALF_TURN_E6) return or(gte(lng, low + FULL_TURN_E6), lte(lng, high));
  if (high > HALF_TURN_E6) return or(gte(lng, low), lte(lng, high - FULL_TURN_E6));
  return between(lng, low, high);
}

function nearbyLabels(userId: string, latE6: number, lngE6: number): SQL {
  const latSpan = Math.ceil((PLACE_RADIUS_M / METRES_PER_DEGREE) * 1_000_000);
  const cosLat = Math.max(Math.cos((latE6 / 1_000_000) * (Math.PI / 180)), 0.01);
  const lngSpan = Math.ceil(latSpan / cosLat);
  const selects = LABELLED_POINTS.map(
    ({ table, label, lat, lng }) =>
      sql`select ${label} as label, ${lat} as lat, ${lng} as lng from ${table} where ${and(
        addedBy(table, userId),
        isNotNull(label),
        sql`trim(${label}) <> ''`,
        between(lat, latE6 - latSpan, latE6 + latSpan),
        lngWithin(lng, lngE6, lngSpan)
      )}`
  );
  const enabled = and(
    eq(userPreferences.userId, userId),
    eq(userPreferences.locationEnabled, true)
  );
  return sql`select label, lat, lng from (${sql.join(selects, sql` union all `)}) places where exists (select 1 from ${userPreferences} where ${enabled}) limit ${PLACE_ROWS}`;
}

export async function nearbyPlaces(
  db: AsyncHandle,
  userId: string,
  latE6: number,
  lngE6: number
): Promise<PlaceSuggestion[]> {
  const rows = await rawAll<{ label: string; lat: unknown; lng: unknown }>(
    db,
    nearbyLabels(userId, latE6, lngE6)
  );
  const byLabel = new Map<string, PlaceSuggestion>();
  for (const row of rows) {
    const distanceM = metresBetween(latE6, lngE6, Number(row.lat), Number(row.lng));
    if (distanceM > PLACE_RADIUS_M) continue;
    const label = row.label.trim();
    const key = label.toLocaleLowerCase();
    const seen = byLabel.get(key);
    if (!seen) byLabel.set(key, { label, distanceM: Math.round(distanceM), uses: 1 });
    else {
      seen.uses += 1;
      seen.distanceM = Math.min(seen.distanceM, Math.round(distanceM));
    }
  }
  return [...byLabel.values()]
    .sort((a, b) => a.distanceM - b.distanceM || b.uses - a.uses || a.label.localeCompare(b.label))
    .slice(0, PLACE_LIMIT);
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
