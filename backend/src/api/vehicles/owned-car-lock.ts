import { and, eq, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { carChangedHands, rowLock } from '../../db/row-locks';
import { vehicles } from '../../db/schema';

export interface LockedCar {
  initialMileage: number | null;
}

export async function lockOwnedCar(
  db: AppHandle,
  vehicleId: string,
  ownerId: string
): Promise<LockedCar> {
  const owned = and(eq(vehicles.id, vehicleId), eq(vehicles.userId, ownerId));
  const [car] = await rawAll<{ initial_mileage: unknown }>(
    db,
    sql`select ${vehicles.initialMileage} as initial_mileage from ${vehicles} where ${owned}${rowLock('no key update')}`
  );
  if (!car) throw carChangedHands();
  const initial = car.initial_mileage;
  return { initialMileage: initial == null ? null : Number(initial) };
}
