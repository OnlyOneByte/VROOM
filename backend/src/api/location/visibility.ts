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

export function withoutHiddenLocation<T extends object>(
  c: Context,
  vehicleId: string,
  value: T
): T {
  const row = value as Record<string, unknown>;
  if (!LOCATION_FIELDS.some((field) => field in row)) return value;
  const me = c.get('user').id;
  if (row.userId === me || row.createdBy === me) return value;
  const vehicle = { kind: 'vehicle' as const, vehicleId };
  if (requestResolver(c).can('vehicle.location.read', vehicle).allow) return value;
  const copy = { ...row };
  for (const field of LOCATION_FIELDS) if (field in copy) copy[field] = null;
  return copy as T;
}
