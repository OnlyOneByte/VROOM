import { and, eq, type SQL } from 'drizzle-orm';
import type { AppHandle } from '../../db/handle';
import { carChangedHands, lockVehicles, ownsCar, ownsCars } from '../../db/row-locks';
import { expenses } from '../../db/schema';
import { ExpenseChangedError, NotFoundError } from '../../errors';
import { assertOdometerInOrder, assertOdometerInOrderLocked } from './odometer-order';
import type { OdometerCheck } from './validation';

export interface SeenExpense {
  updatedAt: Date | null;
  ownerId: string;
  vehicleId: string;
  currency: string;
  fallbackCurrency: string;
}

export interface CarsOfEdit {
  stored: { updatedAt: Date | null; vehicleId: string };
  authorizedCar: string | undefined;
  target: string | undefined;
  odometer: OdometerCheck | null;
  expectedUpdatedAt: Date | undefined;
}

function isMove(from: string, to: string | undefined): to is string {
  return to !== undefined && to !== from;
}

export function stillOwnedBy(ownerId: string, vehicleId: string | undefined): SQL | undefined {
  return and(eq(expenses.userId, ownerId), ownsCar(vehicleId ?? expenses.vehicleId, ownerId));
}

export function stillOwnedOnRoute(
  ownerId: string,
  from: string,
  to: string | undefined
): SQL | undefined {
  if (!isMove(from, to)) return stillOwnedBy(ownerId, to);
  return and(
    eq(expenses.userId, ownerId),
    eq(expenses.vehicleId, from),
    ownsCars([from, to], ownerId)
  );
}

export function refusedEdit(now: { updatedAt: Date | null } | undefined, expected?: Date): Error {
  if (!now) return new NotFoundError('Resource');
  if (expected && now.updatedAt?.getTime() !== expected.getTime()) {
    return new ExpenseChangedError(now.updatedAt);
  }
  return carChangedHands();
}

export async function lockCarsForEdit(tx: AppHandle, edit: CarsOfEdit): Promise<boolean> {
  const { stored, authorizedCar, target, odometer } = edit;
  if (!isMove(authorizedCar ?? stored.vehicleId, target)) {
    await assertOdometerInOrder(tx, odometer);
    return false;
  }
  if (authorizedCar && stored.vehicleId !== authorizedCar) {
    throw refusedEdit(stored, edit.expectedUpdatedAt);
  }
  await lockVehicles(tx, [stored.vehicleId, target]);
  await assertOdometerInOrderLocked(tx, odometer);
  return true;
}

export async function storedEditVersion(tx: AppHandle, id: string) {
  const [row] = await tx
    .select({
      updatedAt: expenses.updatedAt,
      groupId: expenses.groupId,
      userId: expenses.userId,
      vehicleId: expenses.vehicleId,
    })
    .from(expenses)
    .where(eq(expenses.id, id));
  return row;
}
