import { and, eq, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockRows, rowLock } from '../../db/row-locks';
import { insurancePolicies, insuranceTermVehicles, vehicles } from '../../db/schema';
import { NotFoundError } from '../../errors';

export async function lockOwnedPolicy(
  tx: AppHandle,
  policyId: string,
  userId: string
): Promise<void> {
  const owned = and(eq(insurancePolicies.id, policyId), eq(insurancePolicies.userId, userId));
  const rows = await rawAll(
    tx,
    sql`select 1 as found from ${insurancePolicies} where ${owned}${rowLock('no key update')}`
  );
  if (rows.length === 0) throw new NotFoundError('Insurance policy');
}

export function lockCoveredCars(tx: AppHandle, termId: string, userId: string): Promise<void> {
  const covered = sql`select ${insuranceTermVehicles.vehicleId} from ${insuranceTermVehicles} where ${eq(insuranceTermVehicles.termId, termId)}`;
  const cars = sql`select 1 from ${vehicles} where ${vehicles.id} in (${covered}) and ${eq(vehicles.userId, userId)} order by ${vehicles.id}`;
  return lockRows(tx, 'share', [cars]);
}
