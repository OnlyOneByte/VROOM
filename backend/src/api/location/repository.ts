import { and, between, eq, gte, isNotNull, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppColumn, AppDb, AppHandle } from '../../db/handle';
import {
  expenses,
  odometerEntries,
  tripCheckins,
  tripDrafts,
  trips,
  userPreferences,
} from '../../db/schema';
import { carsOfUser } from '../../permissions/grants';

export interface DeletedLocations {
  expenses: number;
  odometer: number;
  trips: number;
  drafts: number;
  checkins: number;
}

const NO_DRAFT_POINT = { startLatE6: null, startLngE6: null, locPrecision: null };

const NO_POINT = { latE6: null, lngE6: null, locPrecision: null };
const NO_TRIP_POINTS = {
  startLatE6: null,
  startLngE6: null,
  endLatE6: null,
  endLngE6: null,
  locPrecision: null,
};

type Located =
  | typeof expenses
  | typeof odometerEntries
  | typeof trips
  | typeof tripDrafts
  | typeof tripCheckins;

function reachable(table: Located, userId: string): SQL {
  return sql`${table.vehicleId} in ${carsOfUser(userId)}`;
}

function ownOrAuthored(table: Located, userId: string): SQL | undefined {
  return and(or(eq(table.userId, userId), eq(table.createdBy, userId)), reachable(table, userId));
}

function notByFormerMember(table: Located): SQL | undefined {
  return table === expenses ? isNull(expenses.createdByDeletedAt) : undefined;
}

function addedBy(table: Located, userId: string): SQL | undefined {
  return and(
    or(
      eq(table.createdBy, userId),
      and(eq(table.userId, userId), isNull(table.createdBy), notByFormerMember(table))
    ),
    reachable(table, userId)
  );
}

function anySet(columns: AppColumn[]): SQL | undefined {
  return or(...columns.map((column) => isNotNull(column)));
}

function laterThan(column: AppColumn, now: number): SQL {
  return sql`case when coalesce(${column}, 0) + 1 > ${now} then coalesce(${column}, 0) + 1 else ${now} end`;
}

function clearing(db: AppHandle, userId: string, labels: boolean) {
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
    drafts: db
      .update(tripDrafts)
      .set({ ...NO_DRAFT_POINT, ...(labels && { startLocation: null }) })
      .where(
        and(
          ownOrAuthored(tripDrafts, userId),
          anySet(
            labels ? [tripDrafts.startLatE6, tripDrafts.startLocation] : [tripDrafts.startLatE6]
          )
        )
      )
      .returning({ id: tripDrafts.id }),
    checkins: db
      .delete(tripCheckins)
      .where(ownOrAuthored(tripCheckins, userId))
      .returning({ id: tripCheckins.id }),
  };
}

export interface PlaceSuggestion {
  label: string;
  distanceM: number;
  uses: number;
}

const PLACE_RADIUS_M = 150;
const PLACE_LIMIT = 5;
const METRES_PER_DEGREE = 111_320;
const RADIUS_E6 = (PLACE_RADIUS_M / METRES_PER_DEGREE) * 1_000_000;

type LabelledPoint = { table: Located; label: AppColumn; lat: AppColumn; lng: AppColumn };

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

const FULL_TURN_E6 = 360_000_000;
const HALF_TURN_E6 = 180_000_000;

function lngWithin(lng: AppColumn, lngE6: number, span: number): SQL | undefined {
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
      sql`select ${label} as label, ${lat} as lat, ${lng} as lng, ${table.createdAt} as created from ${table} where ${and(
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
  const dLat = sql`cast(lat - ${latE6} as double precision)`;
  const rawLng = sql`cast(lng - ${lngE6} as double precision)`;
  const dLng = sql`(case when ${rawLng} > ${HALF_TURN_E6} then ${rawLng} - ${FULL_TURN_E6} when ${rawLng} < ${-HALF_TURN_E6} then ${rawLng} + ${FULL_TURN_E6} else ${rawLng} end) * ${cosLat}`;
  const measured = sql`select trim(label) as label, created, ${dLat} * ${dLat} + ${dLng} * ${dLng} as d2 from (${sql.join(selects, sql` union all `)}) points`;
  const spellings = sql`select lower(label) as k, label, count(*) as n, min(created) as first, min(d2) as d2 from (${measured}) near where d2 <= ${RADIUS_E6 ** 2} and exists (select 1 from ${userPreferences} where ${enabled}) group by lower(label), label`;
  const ranked = sql`select label, sum(n) over (partition by k) as uses, min(d2) over (partition by k) as d2, row_number() over (partition by k order by n desc, case when first is null then 1 else 0 end, first, label) as pick from (${spellings}) spelled`;
  return sql`select label, uses, d2 from (${ranked}) places where pick = 1 order by d2, uses desc, label limit ${PLACE_LIMIT}`;
}

export async function nearbyPlaces(
  db: AppHandle,
  userId: string,
  latE6: number,
  lngE6: number
): Promise<PlaceSuggestion[]> {
  const rows = await rawAll<{ label: string; uses: unknown; d2: unknown }>(
    db,
    nearbyLabels(userId, latE6, lngE6)
  );
  return rows
    .map((row) => ({
      label: row.label,
      distanceM: Math.round((Math.sqrt(Number(row.d2)) * METRES_PER_DEGREE) / 1_000_000),
      uses: Number(row.uses),
    }))
    .sort((a, b) => a.distanceM - b.distanceM || b.uses - a.uses || a.label.localeCompare(b.label));
}

export async function deleteLocations(
  db: AppDb,
  userId: string,
  labels: boolean
): Promise<DeletedLocations> {
  if (dbCapabilities().oneStatement) {
    const run = clearing(db, userId, labels);
    const [row] = await rawAll<Record<keyof DeletedLocations, unknown>>(
      db,
      sql`with e as (${run.expenses.getSQL()}), o as (${run.odometer.getSQL()}), t as (${run.trips.getSQL()}), d as (${run.drafts.getSQL()}), c as (${run.checkins.getSQL()}) select (select count(*) from e) as expenses, (select count(*) from o) as odometer, (select count(*) from t) as trips, (select count(*) from d) as drafts, (select count(*) from c) as checkins`
    );
    return {
      expenses: Number(row?.expenses ?? 0),
      odometer: Number(row?.odometer ?? 0),
      trips: Number(row?.trips ?? 0),
      drafts: Number(row?.drafts ?? 0),
      checkins: Number(row?.checkins ?? 0),
    };
  }
  return db.transaction(async (tx) => {
    const run = clearing(tx, userId, labels);
    return {
      expenses: (await run.expenses).length,
      odometer: (await run.odometer).length,
      trips: (await run.trips).length,
      drafts: (await run.drafts).length,
      checkins: (await run.checkins).length,
    };
  });
}
