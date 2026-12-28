import { and, eq, notInArray, type SQL, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { ownsCars, rowLock } from '../../db/row-locks';
import {
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  vehicles,
} from '../../db/schema';
import { ConflictError, NotFoundError } from '../../errors';

export const CARS_CHANGED =
  'The cars on this policy changed while this was being saved. Reload and try again';

export const termCarRows = (where: SQL | undefined) =>
  sql`select 1 from ${insuranceTermVehicles} inner join ${vehicles} on ${eq(vehicles.id, insuranceTermVehicles.vehicleId)} where ${where}`;

export const policyCarRows = (policyId: string, where?: SQL) =>
  termCarRows(
    and(
      sql`${insuranceTermVehicles.termId} in (select ${insuranceTerms.id} from ${insuranceTerms} where ${eq(insuranceTerms.policyId, policyId)})`,
      where
    )
  );

export const outside = (ids: string[]) =>
  ids.length > 0 ? notInArray(insuranceTermVehicles.vehicleId, ids) : undefined;

export function policyCarsWithin(policyId: string, cars: string[]): SQL {
  return sql`not exists (${policyCarRows(policyId, outside(cars))})`;
}

export function termCarsWithin(termId: string, cars: string[]): SQL {
  const others = and(eq(insuranceTermVehicles.termId, termId), outside(cars));
  return sql`not exists (${termCarRows(others)})`;
}

export function refuseChangedCars(covered: readonly string[], held: readonly string[]): void {
  const locked = new Set(held);
  const read = new Set(covered);
  const same = read.size === locked.size && [...read].every((car) => locked.has(car));
  if (!same) throw new ConflictError(CARS_CHANGED);
}

export async function lockOwnedPolicy(
  tx: AppHandle,
  policyId: string,
  userId: string
): Promise<Date | null> {
  const owned = and(eq(insurancePolicies.id, policyId), eq(insurancePolicies.userId, userId));
  const [policy] = await rawAll<{ updated_at: unknown }>(
    tx,
    sql`select ${insurancePolicies.updatedAt} as updated_at from ${insurancePolicies} where ${owned}${rowLock('no key update')}`
  );
  if (!policy) throw new NotFoundError('Insurance policy');
  const raw = policy.updated_at;
  return raw === null || raw === undefined
    ? null
    : (insurancePolicies.updatedAt.mapFromDriverValue(raw as never) as Date);
}

export async function lockCoveredCars(
  tx: AppHandle,
  termId: string,
  userId: string
): Promise<string[] | undefined> {
  if (!dbCapabilities().rowLocks) return undefined;
  const covered = sql`select ${insuranceTermVehicles.vehicleId} from ${insuranceTermVehicles} where ${eq(insuranceTermVehicles.termId, termId)}`;
  const rows = await rawAll<{ id: string }>(
    tx,
    sql`select ${vehicles.id} as id from ${vehicles} where ${vehicles.id} in (${covered}) and ${eq(vehicles.userId, userId)} order by ${vehicles.id}${rowLock('share')}`
  );
  return rows.map((row) => row.id);
}

export function coversOnlyHeldCars(
  termId: string,
  heldCars: readonly string[],
  userId: string
): SQL | undefined {
  const others =
    heldCars.length > 0 ? notInArray(insuranceTermVehicles.vehicleId, [...heldCars]) : undefined;
  const stray = sql`select 1 from ${insuranceTermVehicles} where ${and(eq(insuranceTermVehicles.termId, termId), others)}`;
  return and(ownsCars(heldCars, userId), sql`not exists (${stray})`);
}
