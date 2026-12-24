import type { SplitConfig } from '../../db/types';
import { assertTermPremiumWithinCap, effectiveTermCost } from './hooks';
import { keptTermSplit, requestedTermSplit, splitFromRows, type TermSplit } from './term-split';

export interface NewTermPricing {
  totalCost?: number | null;
  monthlyCost?: number | null;
  startDate: Date;
  endDate: Date;
  vehicleCoverage: { vehicleIds: string[] };
}

export function newTermSplit(
  term: NewTermPricing,
  split: SplitConfig | undefined,
  scale: number,
  timeZone: string | undefined
): TermSplit | undefined {
  const priced = { ...term, totalCost: term.totalCost ?? 0, timeZone };
  assertTermPremiumWithinCap(priced, scale);
  return requestedTermSplit(split, term.vehicleCoverage.vehicleIds, effectiveTermCost(priced));
}

export interface StoredTermPricing {
  totalCost: number;
  monthlyCost?: number | null;
  startDate: Date;
  endDate: Date;
  vehicleIds: string[];
}

export interface StoredPremiumRow {
  vehicleId: string;
  expenseAmount: number;
  splitMethod: string | null;
  groupTotal: number | null;
}

export interface TermEditUpdates {
  totalCost?: number | null;
  monthlyCost?: number | null;
  startDate?: Date;
  endDate?: Date;
  vehicleCoverage?: { vehicleIds: string[] };
}

export interface TermEditPricing {
  storedSplit?: TermSplit;
  splitConfig?: TermSplit;
  premium?: number;
  storedCount: number;
}

function samePricing(previous: StoredTermPricing, next: StoredTermPricing): boolean {
  return (
    previous.totalCost === next.totalCost &&
    (previous.monthlyCost ?? null) === (next.monthlyCost ?? null) &&
    previous.startDate.getTime() === next.startDate.getTime() &&
    previous.endDate.getTime() === next.endDate.getTime()
  );
}

export function termEditPricing(
  previous: StoredTermPricing,
  premiumRows: readonly StoredPremiumRow[],
  request: {
    updates: TermEditUpdates;
    split?: SplitConfig;
    scale: number;
    timeZone?: string;
    recalculate?: boolean;
  }
): TermEditPricing {
  const { updates, split, scale, timeZone, recalculate } = request;
  const rows = [...premiumRows].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
  const storedSplit = splitFromRows(rows);
  const vehicleIds = updates.vehicleCoverage?.vehicleIds ?? previous.vehicleIds;
  const next = {
    totalCost: (updates.totalCost === undefined ? previous.totalCost : updates.totalCost) ?? 0,
    monthlyCost: updates.monthlyCost === undefined ? previous.monthlyCost : updates.monthlyCost,
    startDate: updates.startDate ?? previous.startDate,
    endDate: updates.endDate ?? previous.endDate,
    vehicleIds,
  };
  const premium =
    !recalculate && samePricing(previous, next) && rows.length > 0
      ? rows.reduce((sum, row) => sum + row.expenseAmount, 0)
      : undefined;
  if (premium === undefined) assertTermPremiumWithinCap({ ...next, timeZone }, scale);
  const total = premium ?? effectiveTermCost({ ...next, timeZone });
  const splitConfig = split
    ? requestedTermSplit(split, vehicleIds, total)
    : keptTermSplit(storedSplit, vehicleIds, total);
  return { storedSplit, splitConfig, premium, storedCount: rows.length };
}
