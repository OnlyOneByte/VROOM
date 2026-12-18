import { type SQL, sql } from 'drizzle-orm';
import type { UnitPreferences } from '../../types';
import { convertDistance } from '../../utils/unit-conversions';
import type { ReadableVehicle } from '../../utils/vehicle-access';
import { readableRowsOf } from './vehicle-scope';

export const QUERY_ANNOTATIONS = ['services', 'trips'] as const;
export type QueryAnnotation = (typeof QUERY_ANNOTATIONS)[number];

export const MAX_SERVICES = 500;

export const SERVICE_PART = 2;
export const TRIP_PART = 3;

export interface ServiceAnnotation {
  t: number;
  kind: 'service';
  vehicleId: string;
  vehicleName: string;
  label: string;
  amount: number;
}

export interface TripLane {
  count: number[];
  distance: number[];
}

interface Scope {
  readable: ReadableVehicle[];
  start: number;
  end: number;
}

export interface AnnotationRow {
  part: number;
  idx: number;
  key: string | null;
  cost: number | null;
  n: number;
  vehicle_id: string;
  distance: number | null;
}

export function annotationSelects(wanted: readonly QueryAnnotation[], scope: Scope): SQL[] {
  const selects: SQL[] = [];
  if (wanted.includes('services')) {
    selects.push(sql`SELECT ${sql.raw(String(SERVICE_PART))} AS part, NULL, s.date, NULL, s.description, s.amount, s.rk, NULL, NULL, NULL, s.vehicle_id, NULL
      FROM (
        SELECT e.date, e.vehicle_id, e.description, e.expense_amount AS amount,
          ROW_NUMBER() OVER (ORDER BY e.date DESC, e.id DESC) AS rk
        FROM expenses e
        WHERE ${readableRowsOf('e', scope.readable, { expenses: true })} AND e.category = 'maintenance'
          AND e.date >= ${scope.start} AND e.date < ${scope.end}
        ORDER BY e.date DESC, e.id DESC LIMIT ${MAX_SERVICES + 1}
      ) s`);
  }
  if (wanted.includes('trips')) {
    const seen = scope.readable.filter((v) => v.seesTrips);
    selects.push(sql`SELECT ${sql.raw(String(TRIP_PART))} AS part, NULL, t.trip_date, NULL, NULL, NULL, NULL, NULL, NULL, NULL, t.vehicle_id, t.end_odometer - t.start_odometer
      FROM trips t
      WHERE ${readableRowsOf('t', seen, { expenses: false })}
        AND t.trip_date >= ${scope.start} AND t.trip_date < ${scope.end}`);
  }
  return selects;
}

export function servicesFrom(
  rows: readonly AnnotationRow[],
  names: Map<string, string>
): { services: ServiceAnnotation[]; truncated: boolean } {
  const ordered = rows
    .filter((r) => Number(r.part) === SERVICE_PART)
    .sort((a, b) => Number(a.n) - Number(b.n));
  const truncated = ordered.length > MAX_SERVICES;
  const services = ordered
    .slice(0, MAX_SERVICES)
    .reverse()
    .map((r) => ({
      t: Number(r.idx),
      kind: 'service' as const,
      vehicleId: r.vehicle_id,
      vehicleName: names.get(r.vehicle_id) ?? 'Unknown vehicle',
      label: r.key?.trim() || 'Maintenance',
      amount: Number(r.cost),
    }));
  return { services, truncated };
}

export function tripLaneFrom(
  rows: readonly AnnotationRow[],
  buckets: Array<{ start: number; end: number }>,
  units: { user: UnitPreferences; byVehicle: Map<string, UnitPreferences> }
): TripLane {
  const lane: TripLane = { count: buckets.map(() => 0), distance: buckets.map(() => 0) };
  for (const row of rows) {
    if (Number(row.part) !== TRIP_PART) continue;
    const date = Number(row.idx);
    const i = buckets.findIndex((b) => date >= b.start && date < b.end);
    if (i < 0) continue;
    const from = units.byVehicle.get(row.vehicle_id)?.distanceUnit ?? units.user.distanceUnit;
    lane.count[i] = (lane.count[i] ?? 0) + 1;
    lane.distance[i] =
      (lane.distance[i] ?? 0) +
      convertDistance(Math.max(0, Number(row.distance)), from, units.user.distanceUnit);
  }
  return lane;
}
