/** Split-expense repository: the Drizzle reads, writes and row locks for split expense groups and their legs. */
import { createId } from '@paralleldrive/cuid2';
import { and, eq, getTableColumns, inArray, or, type SQL, sql } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  insertSelect,
  insertSelectFields,
  rawAll,
} from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { carChangedHands, lockKey, ownsCar, ownsCars, rowLock } from '../../db/row-locks';
import type { Expense, NewExpense, PhotoRef, SplitMethod } from '../../db/schema';
import { expenses, photoRefs, photos, userPreferences, vehicles } from '../../db/schema';
import { ConflictError, DatabaseError, NotFoundError, ValidationError } from '../../errors';
import { logger } from '../../utils/logger';
import { minorUnitScale } from '../../utils/money';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { assertNotChanged, latestOf } from './updated-at';
import { percentageToBasisPoints, type SplitConfig, splitConfigVehicleIds } from './validation';

export const legOwnerCurrency = (userId: string) =>
  sql<
    string | null
  >`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, userId)})`;

export const ownerScale = (currency: string | null) => minorUnitScale(currency ?? DEFAULT_CURRENCY);

interface SiblingParams {
  groupId: string;
  userId: string;
  splitMethod: SplitMethod;
  groupTotal: number;
  allocations: Array<{ vehicleId: string; amount: number }>;
  category: string;
  date: Date;
  tags?: string[];
  description?: string;
  sourceType?: string;
  sourceId?: string;
  createdBy?: string | null;
  createdByDeletedAt?: Date | null;
  payerFor?: (vehicleId: string) => string | null;
  updatedAt?: Date;
}

export class ExpenseSplitService {
  computeAllocations(
    config: SplitConfig,
    totalAmount: number
  ): Array<{ vehicleId: string; amount: number }> {
    switch (config.method) {
      case 'even':
        return this.computeEvenSplit(config.vehicleIds, totalAmount);
      case 'absolute':
        return config.allocations.map((a) => ({
          vehicleId: a.vehicleId,
          amount: a.amount,
        }));
      case 'percentage':
        return this.computePercentageSplit(config.allocations, totalAmount);
    }
  }

  computeAllocationsWithin(
    config: SplitConfig,
    totalAmount: number,
    vehicleIds: string[]
  ): Array<{ vehicleId: string; amount: number }> {
    const allocations = this.computeAllocations(config, totalAmount);
    if (allocations.some((allocation) => !vehicleIds.includes(allocation.vehicleId))) {
      throw new ValidationError('Reminder split names a vehicle the reminder does not cover');
    }
    return allocations;
  }

  private computeEvenSplit(
    vehicleIds: string[],
    totalCents: number
  ): Array<{ vehicleId: string; amount: number }> {
    const n = vehicleIds.length;
    const baseCents = Math.floor(totalCents / n);
    const remainderCents = totalCents - baseCents * n;

    return vehicleIds.map((vehicleId, i) => ({
      vehicleId,
      amount: baseCents + (i < remainderCents ? 1 : 0),
    }));
  }

  private computePercentageSplit(
    allocations: Array<{ vehicleId: string; percentage: number }>,
    totalCents: number
  ): Array<{ vehicleId: string; amount: number }> {
    const result: Array<{ vehicleId: string; amount: number }> = [];
    let runningTotal = 0;
    let cumulativePercentage = 0;
    const lastIndex = allocations.length - 1;

    for (let i = 0; i < allocations.length; i++) {
      const { vehicleId, percentage } = allocations[i];
      cumulativePercentage += percentage;
      const cumulativeCents =
        i === lastIndex
          ? totalCents
          : Math.floor((totalCents * percentageToBasisPoints(cumulativePercentage)) / 10_000);
      const amount = Math.max(0, cumulativeCents - runningTotal);

      runningTotal += amount;
      result.push({ vehicleId, amount });
    }

    return result;
  }

  siblingRows(params: SiblingParams): NewExpense[] {
    return params.allocations.map((allocation) => ({
      id: createId(),
      vehicleId: allocation.vehicleId,
      expenseAmount: allocation.amount,
      userId: params.userId,
      createdBy: params.createdBy ?? null,
      groupId: params.groupId,
      groupTotal: params.groupTotal,
      splitMethod: params.splitMethod,
      category: params.category,
      date: params.date,
      tags: params.tags ?? null,
      description: params.description ?? null,
      missedFillup: false,
      sourceType: params.sourceType ?? null,
      sourceId: params.sourceId ?? null,
      paidByDriverId: params.payerFor?.(allocation.vehicleId) ?? null,
      ...(params.createdByDeletedAt ? { createdByDeletedAt: params.createdByDeletedAt } : {}),
      ...(params.updatedAt ? { updatedAt: params.updatedAt } : {}),
    }));
  }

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

  async updateSiblings(tx: AppHandle, params: SiblingUpdate): Promise<Expense[]> {
    if (dbCapabilities().oneStatement) return this.updateSiblingsInOneStatement(tx, params);
    const legs: Expense[] = [];
    for (const { allocation, match } of params.plan.matches) {
      if (!match) {
        legs.push(...(await this.createSiblings(tx, addedLeg(params, allocation))));
        continue;
      }
      const updated = await tx
        .update(expenses)
        .set(keptLeg(params, allocation.amount))
        .where(groupLegs(params, [match.id]))
        .returning();
      legs.push(...updated);
    }

    const removedIds = params.plan.removed.map((leg) => leg.id);
    const [survivor] = legs;
    if (removedIds.length > 0 && survivor) {
      await tx.update(photos).set({ entityId: survivor.id }).where(photosOfLegs(removedIds));
      await tx.delete(expenses).where(groupLegs(params, removedIds));
    }

    return legs;
  }

  private async updateSiblingsInOneStatement(
    tx: AppHandle,
    params: SiblingUpdate
  ): Promise<Expense[]> {
    const planned = params.plan.matches.map(({ allocation, match }) =>
      match
        ? { id: match.id, write: keptLegWrite(tx, params, match.id, allocation.amount) }
        : { id: '', added: this.siblingRows(addedLeg(params, allocation)) }
    );
    const added = planned.flatMap((leg) => leg.added ?? []);
    const writes = planned.flatMap((leg) => leg.write ?? []);
    if (added.length > 0) writes.unshift(insertOwnedLegs(added, params.existing[0].userId));
    const legIds = planned.map((leg) => leg.added?.[0]?.id ?? leg.id);
    const legCtes = writes.map(
      (write, i) =>
        sql`${sql.identifier(`leg${i}`)} as (${write} returning ${aliasedColumns(expenses, 'e')})`
    );
    const rows = await rawAll<Record<string, unknown>>(
      tx,
      sql`with ${sql.join([...legCtes, ...removalCtes(tx, params, legIds[0])], sql`, `)} ${sql.join(
        writes.map((_, i) => sql`select * from ${sql.identifier(`leg${i}`)}`),
        sql` union all `
      )}`
    );
    const legs = new Map(
      rows.map((row) => {
        const leg = decodeAliased<Expense>(expenses, row, 'e');
        return [leg.id, leg];
      })
    );
    if (added.some((row) => !legs.has(row.id as string))) throw carChangedHands();
    return legIds.flatMap((id) => legs.get(id) ?? []);
  }
}

interface SiblingUpdate {
  groupId: string;
  existing: [Expense, ...Expense[]];
  plan: SiblingEditPlan;
  splitMethod: SplitMethod;
  groupTotal: number;
  createdBy: string | null;
  updatedAt: Date;
}

function addedLeg(
  params: SiblingUpdate,
  allocation: { vehicleId: string; amount: number }
): SiblingParams {
  const [template] = params.existing;
  return {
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
    updatedAt: params.updatedAt,
  };
}

function keptLeg(params: SiblingUpdate, amount: number) {
  return {
    expenseAmount: amount,
    groupTotal: params.groupTotal,
    splitMethod: params.splitMethod,
    updatedAt: params.updatedAt,
  };
}

function groupLegs(params: SiblingUpdate, ids: string[]): SQL | undefined {
  return and(
    inArray(expenses.id, ids),
    eq(expenses.groupId, params.groupId),
    eq(expenses.userId, params.existing[0].userId)
  );
}

function photosOfLegs(legIds: string[]): SQL | undefined {
  return and(eq(photos.entityType, 'expense'), inArray(photos.entityId, legIds));
}

function keptLegWrite(tx: AppHandle, params: SiblingUpdate, id: string, amount: number): SQL {
  return tx
    .update(expenses)
    .set(keptLeg(params, amount))
    .where(groupLegs(params, [id]))
    .getSQL();
}

function insertOwnedLegs(rows: readonly NewExpense[], ownerId: string): SQL {
  const columns = Object.values(getTableColumns(expenses)).map((column) =>
    sql.identifier(column.name)
  );
  const selects = rows.map(
    (row) =>
      sql`select ${sql.join(Object.values(insertSelectFields(expenses, row)), sql`, `)} where ${ownsCar(row.vehicleId, ownerId)}`
  );
  return sql`insert into ${expenses} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)}`;
}

function removalCtes(tx: AppHandle, params: SiblingUpdate, survivorId: string | undefined): SQL[] {
  const removedIds = params.plan.removed.map((leg) => leg.id);
  if (removedIds.length === 0 || survivorId === undefined) return [];
  const moved = tx
    .update(photos)
    .set({ entityId: survivorId })
    .where(photosOfLegs(removedIds))
    .getSQL();
  const gone = tx.delete(expenses).where(groupLegs(params, removedIds)).getSQL();
  return [sql`moved_photos as (${moved} returning 1)`, sql`gone_legs as (${gone} returning 1)`];
}

export const expenseSplitService = new ExpenseSplitService();

export interface SiblingEditPlan {
  matches: { allocation: { vehicleId: string; amount: number }; match: Expense | undefined }[];
  removed: Expense[];
}

export interface LockedSplitEdit {
  legs: readonly Expense[];
  removed: readonly Expense[];
}

function splitEditTotal(
  data: { splitConfig: SplitConfig; totalAmount?: number },
  firstOld: Expense
): number {
  return data.splitConfig.method === 'absolute'
    ? data.splitConfig.allocations.reduce((sum, a) => sum + a.amount, 0)
    : (data.totalAmount ?? firstOld.groupTotal ?? firstOld.expenseAmount);
}

export function planSplitEdit(
  data: { splitConfig: SplitConfig; totalAmount?: number },
  legs: readonly Expense[]
): { totalAmount: number; plan: SiblingEditPlan } {
  const [firstOld] = legs;
  if (!firstOld) return { totalAmount: 0, plan: { matches: [], removed: [] } };
  const totalAmount = splitEditTotal(data, firstOld);
  const allocations = expenseSplitService.computeAllocations(data.splitConfig, totalAmount);
  return { totalAmount, plan: planSiblingEdit(legs, allocations) };
}

export function planSiblingEdit(
  existing: readonly Expense[],
  allocations: readonly { vehicleId: string; amount: number }[]
): SiblingEditPlan {
  const unmatchedByVehicle = new Map<string, Expense[]>();
  for (const leg of existing) {
    const legs = unmatchedByVehicle.get(leg.vehicleId) ?? [];
    legs.push(leg);
    unmatchedByVehicle.set(leg.vehicleId, legs);
  }
  const matches = allocations.map((allocation) => ({
    allocation,
    match: unmatchedByVehicle.get(allocation.vehicleId)?.shift(),
  }));
  return { matches, removed: [...unmatchedByVehicle.values()].flat() };
}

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

export async function deleteLockedSplitInOneStatement(
  db: AppHandle,
  groupId: string,
  userId: string,
  carsAtCheck: readonly string[]
): Promise<PhotoRef[]> {
  const legs = await lockedSplitLegsOnCars(db, groupId, userId, carsAtCheck);
  const gonePhotos = db
    .delete(photos)
    .where(photosOfLegs(legs.map((leg) => leg.id)))
    .getSQL();
  const goneLegs = db.delete(expenses).where(legsOf(groupId, userId)).getSQL();
  try {
    const rows = await rawAll<Record<string, unknown>>(
      db,
      sql`with gone_photos as (${gonePhotos} returning ${photos.id} as id), gone_legs as (${goneLegs} returning 1)
      select ${aliasedColumns(photoRefs, 'r')} from ${photoRefs} where ${photoRefs.photoId} in (select id from gone_photos)`
    );
    return rows.map((row) => decodeAliased<PhotoRef>(photoRefs, row, 'r'));
  } catch (error) {
    logger.error('Failed to delete split expense', {
      groupId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DatabaseError('Failed to delete split expense', error);
  }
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
