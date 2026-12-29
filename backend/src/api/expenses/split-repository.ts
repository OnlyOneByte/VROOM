import { and, eq, inArray, or, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, insertSelect, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { carChangedHands, lockKey, ownsCar, ownsCars, rowLock } from '../../db/row-locks';
import type { Expense, NewExpense, SplitMethod } from '../../db/schema';
import { expenses, photos, userPreferences, vehicles } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { ConflictError, NotFoundError } from '../../errors';
import {
  ExpenseSplitService,
  type LockedSplitEdit,
  planSplitEdit,
  type SiblingEditPlan,
  type SiblingParams,
  splitConfigVehicleIds,
} from './split-service';
import { assertNotChanged, latestOf } from './updated-at';

export class ExpenseSplitWriter extends ExpenseSplitService {
  async createSiblings(tx: AppHandle, params: SiblingParams): Promise<Expense[]> {
    const rows = this.siblingRows(params);
    const siblings = new Map<NewExpense, Expense>();

    for (const newExpense of [...rows].sort(byCarId)) {
      const [inserted] = await rawAll<Record<string, unknown>>(
        tx,
        sql`${insertSelect(expenses, newExpense, sql`where ${ownsCar(newExpense.vehicleId, params.userId)}`)} returning ${aliasedColumns(expenses, 'e')}`
      );
      if (!inserted) throw carChangedHands();
      siblings.set(newExpense, decodeAliased<Expense>(expenses, inserted, 'e'));
    }

    return rows.flatMap((row) => siblings.get(row) ?? []);
  }

  async updateSiblings(
    tx: AppHandle,
    params: {
      groupId: string;
      existing: [Expense, ...Expense[]];
      plan: SiblingEditPlan;
      splitMethod: SplitMethod;
      groupTotal: number;
      createdBy: string | null;
      updatedAt: Date;
    }
  ): Promise<Expense[]> {
    const [template] = params.existing;

    const groupLegs = (ids: string[]) =>
      and(
        inArray(expenses.id, ids),
        eq(expenses.groupId, params.groupId),
        eq(expenses.userId, template.userId)
      );
    const { updatedAt } = params;
    const legs: Expense[] = [];
    for (const { allocation, match } of params.plan.matches) {
      if (!match) {
        const created = await this.createSiblings(tx, {
          groupId: params.groupId,
          userId: template.userId,
          createdBy: params.createdBy,
          createdByDeletedAt: formerMemberMarker(params.existing, params.createdBy),
          splitMethod: params.splitMethod,
          groupTotal: params.groupTotal,
          allocations: [allocation],
          category: template.category,
          date: template.date,
          tags: template.tags ?? undefined,
          description: template.description ?? undefined,
          sourceType: template.sourceType ?? undefined,
          sourceId: template.sourceId ?? undefined,
          updatedAt,
        });
        legs.push(...created);
        continue;
      }
      const updated = await tx
        .update(expenses)
        .set({
          expenseAmount: allocation.amount,
          groupTotal: params.groupTotal,
          splitMethod: params.splitMethod,
          updatedAt,
        })
        .where(groupLegs([match.id]))
        .returning();
      legs.push(...updated);
    }

    const removedIds = params.plan.removed.map((leg) => leg.id);
    const [survivor] = legs;
    if (removedIds.length > 0 && survivor) {
      await tx
        .update(photos)
        .set({ entityId: survivor.id })
        .where(and(eq(photos.entityType, 'expense'), inArray(photos.entityId, removedIds)));
      await tx.delete(expenses).where(groupLegs(removedIds));
    }

    return legs;
  }
}

export const expenseSplitWriter = new ExpenseSplitWriter();

function byCarId(a: NewExpense, b: NewExpense): number {
  if (a.vehicleId === b.vehicleId) return 0;
  return a.vehicleId < b.vehicleId ? -1 : 1;
}

function formerMemberMarker(legs: readonly Expense[], createdBy: string | null): Date | null {
  if (createdBy !== null) return null;
  return legs.find((leg) => leg.createdByDeletedAt)?.createdByDeletedAt ?? null;
}

const legsOf = (groupId: string, userId: string) =>
  and(eq(expenses.groupId, groupId), eq(expenses.userId, userId));

interface SplitGroup {
  groupId: string;
  userId: string;
  addedCars?: readonly string[];
}

type SplitLegsQuery = (afterLocks: SQL | undefined, lock: SQL) => SQL;

async function selectLockedSplitLegs<T>(
  db: AppHandle,
  { groupId, userId, addedCars = [] }: SplitGroup,
  legs: SplitLegsQuery
): Promise<T[]> {
  if (!dbCapabilities().rowLocks || !inAsyncTransaction()) {
    return rawAll<T>(db, legs(undefined, sql``));
  }
  await lockKey(db, `split-group:${userId}:${groupId}`);
  const legCars = sql`${vehicles.id} in (select ${expenses.vehicleId} from ${expenses} where ${legsOf(groupId, userId)})`;
  const cars = addedCars.length > 0 ? or(legCars, inArray(vehicles.id, [...addedCars])) : legCars;
  const prefs = sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}${rowLock('key share')}`;
  const ownedCars = and(
    cars,
    eq(vehicles.userId, userId),
    sql`(select count(*) from locked_prefs) >= 0`
  );
  const carRows = sql`select 1 from ${vehicles} where ${ownedCars} order by ${vehicles.id}${rowLock('share')}`;
  const afterLocks = sql`(select count(*) from locked_cars) >= 0`;
  return rawAll<T>(
    db,
    sql`with locked_prefs as (${prefs}), locked_cars as (${carRows}) ${legs(afterLocks, rowLock('update'))}`
  );
}

export interface LockedSplitLeg {
  id: string;
  vehicleId: string;
}

export function lockedSplitLegs(
  db: AppHandle,
  groupId: string,
  userId: string
): Promise<LockedSplitLeg[]> {
  return selectLockedSplitLegs<LockedSplitLeg>(
    db,
    { groupId, userId },
    (afterLocks, lock) =>
      sql`select ${expenses.id} as id, ${expenses.vehicleId} as "vehicleId" from ${expenses} where ${and(legsOf(groupId, userId), afterLocks)}${lock}`
  );
}

export async function lockedSplitLegIds(
  db: AppHandle,
  groupId: string,
  userId: string
): Promise<string[]> {
  return (await lockedSplitLegs(db, groupId, userId)).map((leg) => leg.id);
}

function onCarsAtCheck(legs: readonly LockedSplitLeg[], carsAtCheck: readonly string[]): boolean {
  const cars = new Set(legs.map((leg) => leg.vehicleId));
  const checked = new Set(carsAtCheck);
  return cars.size === checked.size && [...cars].every((car) => checked.has(car));
}

export async function lockedSplitLegsOnCars(
  db: AppHandle,
  groupId: string,
  userId: string,
  carsAtCheck: readonly string[]
): Promise<LockedSplitLeg[]> {
  const legs = await lockedSplitLegs(db, groupId, userId);
  if (legs.length > 0 && onCarsAtCheck(legs, carsAtCheck)) return legs;
  const settled = dbCapabilities().rowLocks ? await lockedSplitLegs(db, groupId, userId) : legs;
  if (settled.length === 0) throw new NotFoundError('Split expense');
  if (!onCarsAtCheck(settled, carsAtCheck)) {
    throw new ConflictError('This split changed while deleting. Reload and try again.');
  }
  return settled;
}

export async function lockedSplitLegsForEdit(
  db: AppHandle,
  groupId: string,
  userId: string,
  addedCars: readonly string[]
): Promise<{ legs: Expense[]; carsOwned: boolean }> {
  const owned = ownsCars(addedCars, userId);
  const rows = await selectLockedSplitLegs<Record<string, unknown>>(
    db,
    { groupId, userId, addedCars },
    (afterLocks, lock) =>
      sql`select ${aliasedColumns(expenses, 'e')}, case when ${owned} then 1 else 0 end as owned from ${expenses} where ${and(legsOf(groupId, userId), afterLocks)} order by ${expenses.createdAt}, ${expenses.id}${lock}`
  );
  return {
    legs: rows.map((row) => decodeAliased<Expense>(expenses, row, 'e')),
    carsOwned: Number(rows[0]?.owned) === 1,
  };
}

export async function lockedSplitEditPlan(
  tx: AppHandle,
  edit: {
    groupId: string;
    data: { splitConfig: SplitConfig; totalAmount?: number };
    userId: string;
    expectedUpdatedAt: Date | undefined;
    authorizeEdit: ((locked: LockedSplitEdit) => Promise<void>) | undefined;
  }
) {
  const cars = splitConfigVehicleIds(edit.data.splitConfig);
  const { legs, carsOwned } = await lockedSplitLegsForEdit(tx, edit.groupId, edit.userId, cars);
  const { totalAmount, plan } = planSplitEdit(edit.data, legs);
  await edit.authorizeEdit?.({ legs, removed: plan.removed });
  const [firstOld, ...restOld] = legs;
  if (!firstOld) throw new NotFoundError('Split expense');
  const existing: [Expense, ...Expense[]] = [firstOld, ...restOld];
  const legTimes = existing.map((leg) => leg.updatedAt);
  assertNotChanged(latestOf(legTimes), edit.expectedUpdatedAt);
  if (!carsOwned) throw carChangedHands();
  return { existing, plan, totalAmount, legTimes };
}
