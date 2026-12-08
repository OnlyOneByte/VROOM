import { and, eq, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { userPreferences } from '../../db/schema';
import type { LocationPrecision } from '../../db/types';
import { authoredBy } from '../../permissions/authorize';

export const LAT_E6_MAX = 90_000_000;
export const LNG_E6_MAX = 180_000_000;

export const latE6Schema = z.number().int().min(-LAT_E6_MAX).max(LAT_E6_MAX);
export const lngE6Schema = z.number().int().min(-LNG_E6_MAX).max(LNG_E6_MAX);

const MICRODEGREE_GRID: Record<LocationPrecision, number> = {
  exact: 1,
  approx: 10_000,
  city: 100_000,
};

export function coarsenE6(value: number, precision: LocationPrecision): number {
  const step = MICRODEGREE_GRID[precision];
  return Math.round(value / step) * step || 0;
}

type Pair = { lat: number | null | undefined; lng: number | null | undefined };

export function pairIsComplete({ lat, lng }: Pair): boolean {
  return (lat === undefined) === (lng === undefined) && (lat === null) === (lng === null);
}

export const PAIR_MESSAGE = 'Send both coordinates of a location, or neither';

function enabledFor(actorId: string): SQL | undefined {
  return and(eq(userPreferences.userId, actorId), eq(userPreferences.locationEnabled, true));
}

type Floor = LocationPrecision | null | undefined;

function coordinate(actorId: string, value: number, floor: Floor): SQL {
  const at = (precision: LocationPrecision) =>
    sql`cast(${coarsenE6(value, coarser(precision, floor))} as integer)`;
  return sql`(select case ${userPreferences.locationPrecision} when 'approx' then ${at('approx')} when 'city' then ${at('city')} else ${at('exact')} end from ${userPreferences} where ${enabledFor(actorId)})`;
}

function precisionOf(actorId: string, floor: Floor): SQL {
  const label = (precision: LocationPrecision) => sql`cast(${coarser(precision, floor)} as text)`;
  const applied =
    floor && floor !== 'exact'
      ? sql`case ${userPreferences.locationPrecision} when 'approx' then ${label('approx')} when 'city' then ${label('city')} else ${label('exact')} end`
      : sql`${userPreferences.locationPrecision}`;
  return sql`(select ${applied} from ${userPreferences} where ${enabledFor(actorId)})`;
}

export type StoredCoordinates<K extends string> = Partial<Record<K | 'locPrecision', SQL | null>>;

type LocationColumn =
  | (typeof POINT_KEYS)[number]
  | (typeof TRIP_POINT_KEYS)[number]
  | 'locPrecision';

export type WithStoredLocation<T> = {
  [K in keyof T]: K extends LocationColumn ? T[K] | SQL : T[K];
};

export function storedCoordinates<K extends string>(
  actorId: string,
  input: Partial<Record<K, number | null>>,
  floor?: LocationPrecision | null
): StoredCoordinates<K> {
  const out: StoredCoordinates<K> = {};
  const values = Object.entries(input) as [K, number | null | undefined][];
  for (const [key, value] of values) {
    if (value !== undefined) out[key] = value === null ? null : coordinate(actorId, value, floor);
  }
  if (values.some(([, value]) => typeof value === 'number')) {
    out.locPrecision = precisionOf(actorId, floor);
  } else if (values.length > 0 && values.every(([, value]) => value === null)) {
    out.locPrecision = null;
  }
  return out;
}

export function authoredCoordinates<K extends string>(
  row: { userId: string; createdBy?: string | null },
  actorId: string,
  coordinates: Partial<Record<K, number | null>>
): Partial<Record<K, number | null>> {
  return authoredBy(row, actorId) ? coordinates : {};
}

export function splitCoordinates<T extends object, K extends keyof T & string>(
  input: T,
  keys: readonly K[]
): { coordinates: Partial<Record<K, number | null>>; rest: Omit<T, K> } {
  const coordinates: Partial<Record<K, number | null>> = {};
  const rest = { ...input } as Record<string, unknown>;
  for (const key of keys) {
    const value = rest[key];
    delete rest[key];
    if (value !== undefined) coordinates[key] = value as number | null;
  }
  return { coordinates, rest: rest as Omit<T, K> };
}

const PRECISION_ORDER: readonly LocationPrecision[] = ['exact', 'approx', 'city'];

function coarser(a: LocationPrecision, b: unknown): LocationPrecision {
  const rank = PRECISION_ORDER.indexOf(b as LocationPrecision);
  return rank > PRECISION_ORDER.indexOf(a) ? (b as LocationPrecision) : a;
}

const inRange = (value: unknown, max: number): value is number =>
  Number.isInteger(value) && Math.abs(value as number) <= max;

export function restoredLocation<T extends Record<string, unknown>>(
  row: T,
  pairs: readonly (readonly [string, string])[],
  precision: LocationPrecision | null
): T {
  const out: Record<string, unknown> = { ...row };
  const applied = coarser(precision ?? 'exact', row.locPrecision);
  let kept = false;
  for (const [latKey, lngKey] of pairs) {
    const lat = row[latKey];
    const lng = row[lngKey];
    const valid = precision !== null && inRange(lat, LAT_E6_MAX) && inRange(lng, LNG_E6_MAX);
    out[latKey] = valid ? coarsenE6(lat, applied) : null;
    out[lngKey] = valid ? coarsenE6(lng, applied) : null;
    kept ||= valid;
  }
  out.locPrecision = kept ? applied : null;
  return out as T;
}

export const ENTRY_POINT_PAIRS = [['latE6', 'lngE6']] as const;
export const TRIP_POINT_PAIRS = [
  ['startLatE6', 'startLngE6'],
  ['endLatE6', 'endLngE6'],
] as const;

export const POINT_KEYS = ['latE6', 'lngE6'] as const;
export const TRIP_POINT_KEYS = ['startLatE6', 'startLngE6', 'endLatE6', 'endLngE6'] as const;
