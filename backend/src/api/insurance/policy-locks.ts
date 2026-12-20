import { and, eq, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { lockRows, rowLock, vehicleRow } from '../../db/row-locks';
import { insurancePolicies, insuranceTermVehicles } from '../../db/schema';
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

export async function lockCoveredCars(tx: AppHandle, termId: string): Promise<void> {
  if (ACTIVE_DIALECT !== 'pg') return;
  const covered = await tx
    .select({ vehicleId: insuranceTermVehicles.vehicleId })
    .from(insuranceTermVehicles)
    .where(eq(insuranceTermVehicles.termId, termId));
  const cars = [...new Set(covered.map((row) => row.vehicleId))].sort();
  await lockRows(tx, 'share', cars.map(vehicleRow));
}
