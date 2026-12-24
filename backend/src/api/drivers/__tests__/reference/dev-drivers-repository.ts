import { and, eq, isNull } from 'drizzle-orm';
import { firstRow } from '../../../../db/first-row';
import type { AppDb } from '../../../../db/handle';
import { users, vehicleDrivers } from '../../../../db/schema';
import type { DriverView } from '../../repository';

export async function listDrivers(db: AppDb, vehicleId: string): Promise<DriverView[]> {
  const rows = await db
    .select({ driver: vehicleDrivers, displayName: users.displayName })
    .from(vehicleDrivers)
    .leftJoin(users, eq(users.id, vehicleDrivers.userId))
    .where(eq(vehicleDrivers.vehicleId, vehicleId))
    .orderBy(vehicleDrivers.createdAt);
  return rows.map(({ driver, displayName }) => ({
    id: driver.id,
    vehicleId: driver.vehicleId,
    userId: driver.userId,
    name: driver.userId && displayName ? displayName : driver.name,
    color: driver.color,
    archived: driver.archivedAt !== null,
  }));
}

export async function ownDriverId(
  db: AppDb,
  vehicleId: string,
  userId: string
): Promise<string | null> {
  const row = await db
    .select({ id: vehicleDrivers.id })
    .from(vehicleDrivers)
    .where(
      and(
        eq(vehicleDrivers.vehicleId, vehicleId),
        eq(vehicleDrivers.userId, userId),
        isNull(vehicleDrivers.archivedAt)
      )
    )
    .then(firstRow);
  return row?.id ?? null;
}
