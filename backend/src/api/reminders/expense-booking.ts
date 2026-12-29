import { createId } from '@paralleldrive/cuid2';
import { and, inArray, isNotNull } from 'drizzle-orm';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import type { Expense, Reminder } from '../../db/schema';
import { expenses, vehicles } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { ValidationError } from '../../errors';
import { createSiblings } from '../expenses/split-repository';
import { expenseSplitService } from '../expenses/split-service';
import type { ClaimExpectation } from './claim-expectation';
import type { ReminderWithVehicles } from './repository';

export async function archivedAmong(vehicleIds: string[]): Promise<ReadonlySet<string>> {
  if (vehicleIds.length < 2) return new Set();
  const rows = await appContext()
    .asyncDb.select({ id: vehicles.id })
    .from(vehicles)
    .where(and(inArray(vehicles.id, vehicleIds), isNotNull(vehicles.archivedAt)));
  return new Set(rows.map((row) => row.id));
}

export function splitBookingCars(
  reminder: Reminder,
  vehicleIds: string[],
  archived: ReadonlySet<string>
): string[] {
  const splitConfig = reminder.expenseSplitConfig as SplitConfig | null;
  if (reminder.type !== 'expense' || !splitConfig || vehicleIds.length === 0) return [];
  return expenseSplitService
    .computeAllocations(splitConfig, reminder.expenseAmount ?? 0)
    .map((allocation) => allocation.vehicleId)
    .filter((id) => !archived.has(id));
}

export function bookingExpectation(
  reminder: Reminder,
  vehicleIds: string[],
  archived: ReadonlySet<string>
): ClaimExpectation {
  if (reminder.type !== 'expense') return { ownerId: reminder.userId };
  return {
    ownerId: reminder.userId,
    splitConfig: reminder.expenseSplitConfig ?? null,
    cars: splitBookingCars(reminder, vehicleIds, archived),
  };
}

export async function createExpenseFromReminder(
  tx: AppHandle,
  { reminder, vehicleIds }: ReminderWithVehicles,
  dueDate: Date,
  archived: ReadonlySet<string> = new Set()
): Promise<Expense[]> {
  const splitConfig = reminder.expenseSplitConfig as SplitConfig | null;
  const amount = reminder.expenseAmount ?? 0;
  const category = reminder.expenseCategory ?? 'misc';

  if (!splitConfig) {
    const vehicleId = vehicleIds.find((id) => !archived.has(id));
    if (!vehicleId) {
      throw new ValidationError('Reminder has no linked vehicle to create an expense for');
    }
    const [expense] = await tx
      .insert(expenses)
      .values({
        id: createId(),
        vehicleId,
        userId: reminder.userId,
        category,
        tags: reminder.expenseTags ?? null,
        date: dueDate,
        description: reminder.expenseDescription ?? null,
        expenseAmount: amount,
        missedFillup: false,
        mileage: null,
        volume: null,
        fuelType: null,
        sourceType: 'reminder',
        sourceId: reminder.id,
      })
      .returning();
    if (!expense) throw new Error('Expense insert returned no row');
    return [expense];
  }

  const allocations = expenseSplitService
    .computeAllocationsWithin(splitConfig, amount, vehicleIds)
    .filter((allocation) => !archived.has(allocation.vehicleId));
  if (allocations.length === 0) {
    throw new ValidationError('Reminder has no linked vehicle to create an expense for');
  }
  const groupId = createId();

  return createSiblings(tx, {
    groupId,
    userId: reminder.userId,
    splitMethod: splitConfig.method,
    groupTotal: allocations.reduce((sum, allocation) => sum + allocation.amount, 0),
    allocations,
    category,
    date: dueDate,
    tags: reminder.expenseTags ?? undefined,
    description: reminder.expenseDescription ?? undefined,
    sourceType: 'reminder',
    sourceId: reminder.id,
  });
}
