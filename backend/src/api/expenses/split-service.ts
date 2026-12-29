import { createId } from '@paralleldrive/cuid2';
import type { Expense, NewExpense, SplitMethod } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { ValidationError } from '../../errors';

export function percentageToBasisPoints(percentage: number): number {
  return Math.round(percentage * 100);
}

export function splitConfigVehicleIds(
  config:
    | { method: 'even'; vehicleIds: string[] }
    | { method: 'absolute' | 'percentage'; allocations: { vehicleId: string }[] }
): string[] {
  const ids =
    config.method === 'even' ? config.vehicleIds : config.allocations.map((a) => a.vehicleId);
  return [...new Set(ids)];
}

export interface SiblingParams {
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
