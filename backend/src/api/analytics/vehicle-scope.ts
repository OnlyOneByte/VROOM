import { eq, inArray, type SQL, sql } from 'drizzle-orm';
import { sqlFalse } from '../../db/dialect';
import { expenses, type Vehicle, type vehicles } from '../../db/schema';
import {
  FINANCIAL_CATEGORIES,
  FINANCIAL_SOURCE_TYPES,
  type ReadableVehicle,
  readableExpensesScope,
} from '../../utils/vehicle-access';
import type { VehicleFilter } from './shared';

type Alias = 'e' | 'x' | 't';

export function vehicleFilterCondition(
  column: typeof expenses.vehicleId | typeof vehicles.id,
  filter: VehicleFilter
): SQL | undefined {
  if (!filter) return undefined;
  return filter.length > 0 ? inArray(column, [...filter]) : sqlFalse();
}

export function ownerScope(
  userId: string,
  filter: VehicleFilter,
  readable: readonly ReadableVehicle[] | undefined
): SQL[] {
  if (readable) return [readableExpensesScope(readable)];
  const vehicleCondition = vehicleFilterCondition(expenses.vehicleId, filter);
  return vehicleCondition
    ? [eq(expenses.userId, userId), vehicleCondition]
    : [eq(expenses.userId, userId)];
}

export function vehicleName(v: {
  year: number;
  make: string;
  model: string;
  nickname: string | null;
}): string {
  return v.nickname || `${v.year} ${v.make} ${v.model}`;
}

export function knownVehicleNames(
  scope: readonly ReadableVehicle[],
  known: ReadonlyMap<string, Vehicle>
): Map<string, string> {
  const names = new Map<string, string>();
  for (const { vehicleId, ownerId } of scope) {
    const car = known.get(vehicleId);
    if (car?.userId === ownerId) names.set(vehicleId, vehicleName(car));
  }
  return names;
}

export function inList(values: readonly string[]): SQL {
  return sql.join(
    values.map((v) => sql`${v}`),
    sql`, `
  );
}

function hiddenFinancials(alias: Alias): SQL {
  const source = sql.raw(`${alias}.source_type`);
  const category = sql.raw(`${alias}.category`);
  return sql`(${source} IS NULL OR ${source} NOT IN (${inList(FINANCIAL_SOURCE_TYPES)})) AND ${category} NOT IN (${inList(FINANCIAL_CATEGORIES)})`;
}

export function readableRowsOf(
  alias: Alias,
  scope: readonly ReadableVehicle[],
  { expenses }: { expenses: boolean }
): SQL {
  if (scope.length === 0) return sqlFalse();
  const vehicle = sql.raw(`${alias}.vehicle_id`);
  const owner = sql.raw(`${alias}.user_id`);
  const parts = scope.map((v) => {
    const hide = expenses && v.hideFinancials ? sql` AND ${hiddenFinancials(alias)}` : sql``;
    return sql`(${vehicle} = ${v.vehicleId} AND ${owner} = ${v.ownerId}${hide})`;
  });
  return sql`(${sql.join(parts, sql` OR `)})`;
}

export function readableDriver(scope: readonly ReadableVehicle[]): SQL {
  const hidden = scope.filter((v) => !v.seesDrivers).map((v) => v.vehicleId);
  const driver = sql`COALESCE(e.paid_by_driver_id, '')`;
  return hidden.length
    ? sql`(CASE WHEN e.vehicle_id IN (${inList(hidden)}) THEN '' ELSE ${driver} END)`
    : driver;
}

export function ownedScope(userId: string, vehicleIds: readonly string[]): ReadableVehicle[] {
  return vehicleIds.map((vehicleId) => ({
    vehicleId,
    ownerId: userId,
    hideFinancials: false,
    seesTrips: true,
    seesDrivers: true,
    archived: false,
  }));
}
