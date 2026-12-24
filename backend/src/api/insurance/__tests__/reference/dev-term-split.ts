import { repos } from '../../../../app-context';
import type { SplitConfig } from '../../../../db/types';
import { ValidationError } from '../../../../errors';
import { percentagesSumTo100, splitConfigVehicleIds } from '../../../expenses/validation';

export type TermSplit = Exclude<SplitConfig, { method: 'even' }>;

function sameVehicles(split: TermSplit, vehicleIds: string[]): boolean {
  const ids = splitConfigVehicleIds(split);
  return ids.length === vehicleIds.length && ids.every((id) => vehicleIds.includes(id));
}

function percentagesFrom(rows: { vehicleId: string; expenseAmount: number }[], total: number) {
  const allocations = rows.map((row) => ({
    vehicleId: row.vehicleId,
    percentage: Math.round((row.expenseAmount * 10_000) / total) / 100,
  }));
  const drift = 100 - allocations.reduce((sum, a) => sum + a.percentage, 0);
  const last = allocations.at(-1);
  if (last) last.percentage = Math.round((last.percentage + drift) * 100) / 100;
  return allocations;
}

export async function storedTermPremium(termId: string, userId: string) {
  const rows = (await repos().expenses.findBySource('insurance_term', termId, userId)).sort(
    (a, b) => a.vehicleId.localeCompare(b.vehicleId)
  );
  return {
    split: splitFromRows(rows),
    shares: rows.map((row) => ({ vehicleId: row.vehicleId, amount: row.expenseAmount })),
  };
}

export async function storedTermSplit(
  termId: string,
  userId: string
): Promise<TermSplit | undefined> {
  return (await storedTermPremium(termId, userId)).split;
}

type TermRows = {
  vehicleId: string;
  expenseAmount: number;
  splitMethod: string | null;
  groupTotal: number | null;
}[];

export function splitFromRows(rows: TermRows): TermSplit | undefined {
  const method = rows[0]?.splitMethod;
  const total = rows[0]?.groupTotal ?? 0;
  if (method === 'absolute') {
    return {
      method,
      allocations: rows.map((row) => ({ vehicleId: row.vehicleId, amount: row.expenseAmount })),
    };
  }
  if (method === 'percentage' && total > 0) {
    return { method, allocations: percentagesFrom(rows, total) };
  }
  return undefined;
}

export function termSplitKey(split: TermSplit | undefined): string {
  if (!split) return 'even';
  const allocations = [...split.allocations].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
  return JSON.stringify({ ...split, allocations });
}

export function requestedTermSplit(
  split: SplitConfig | undefined,
  vehicleIds: string[],
  total: number
): TermSplit | undefined {
  if (!split || split.method === 'even' || vehicleIds.length < 2) return undefined;
  if (!sameVehicles(split, vehicleIds)) {
    throw new ValidationError('The split must cover exactly the vehicles on this term');
  }
  if (split.method === 'percentage' && !percentagesSumTo100(split.allocations)) {
    throw new ValidationError('Split percentages must total 100%');
  }
  if (split.method === 'absolute') {
    const sum = split.allocations.reduce((acc, a) => acc + a.amount, 0);
    if (sum !== total) throw new ValidationError('Split amounts must total the premium');
  }
  return split;
}

export function keptTermSplit(
  stored: TermSplit | undefined,
  vehicleIds: string[],
  total: number
): TermSplit | undefined {
  if (!stored || !sameVehicles(stored, vehicleIds)) {
    if (stored?.method === 'absolute') {
      throw new ValidationError(
        "This term's premium is split by fixed amounts. Send a split for the vehicles it now covers."
      );
    }
    return undefined;
  }
  if (stored.method === 'absolute') {
    const sum = stored.allocations.reduce((acc, a) => acc + a.amount, 0);
    if (sum !== total) {
      throw new ValidationError(
        "This term's premium is split by fixed amounts that no longer add up to it. Send a split that does."
      );
    }
  }
  return stored;
}

export const DEV_SOURCE = '37abb8b:backend/src/api/insurance/term-split.ts';
