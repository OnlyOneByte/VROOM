import type { Context } from 'hono';
import { requestResolver } from '../../permissions/grants';

const LOCATION_FIELDS = [
  'latE6',
  'lngE6',
  'locPrecision',
  'startLatE6',
  'startLngE6',
  'endLatE6',
  'endLngE6',
] as const;

const PLACE_FIELDS = ['startLocation', 'endLocation'] as const;

export function seesLocation(
  c: Context,
  vehicleId: string,
  row: { userId?: unknown; createdBy?: unknown }
): boolean {
  const me = c.get('user').id;
  if (row.userId === me || row.createdBy === me) return true;
  const vehicle = { kind: 'vehicle' as const, vehicleId };
  return requestResolver(c).can('vehicle.location.read', vehicle).allow;
}

function withoutFields<T extends object>(
  c: Context,
  vehicleId: string,
  value: T,
  fields: readonly string[]
): T {
  const row = value as Record<string, unknown>;
  if (!fields.some((field) => field in row)) return value;
  if (seesLocation(c, vehicleId, row)) return value;
  const copy = { ...row };
  for (const field of fields) if (field in copy) copy[field] = null;
  return copy as T;
}

export function withoutHiddenLocation<T extends object>(
  c: Context,
  vehicleId: string,
  value: T
): T {
  return withoutFields(c, vehicleId, value, LOCATION_FIELDS);
}

export function withoutHiddenTripInProgress<T extends object>(
  c: Context,
  vehicleId: string,
  value: T
): T {
  return withoutFields(c, vehicleId, value, [...LOCATION_FIELDS, ...PLACE_FIELDS]);
}
