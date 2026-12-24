import { z } from 'zod';
import { isValidTimeZone } from '../../utils/time-zone';
import { effectiveTermCost } from './hooks';
import type { FullTerm } from './read';

export const premiumCheckQuery = z.object({
  timeZone: z.string().max(64).refine(isValidTimeZone, 'Unknown time zone'),
});

export interface PremiumCheck {
  stored: number;
  recalculated: number;
  offer: boolean;
}

function pricedByMonth(term: FullTerm): boolean {
  return !((term.totalCost ?? 0) > 0) && (term.monthlyCost ?? 0) > 0;
}

function storedPremium(term: FullTerm): number {
  return term.premiumRows.reduce((sum, row) => sum + row.expenseAmount, 0);
}

export function premiumCheck(term: FullTerm, timeZone: string): PremiumCheck {
  const stored = storedPremium(term);
  const recalculated = effectiveTermCost({
    totalCost: term.totalCost ?? 0,
    monthlyCost: term.monthlyCost,
    startDate: term.startDate,
    endDate: term.endDate,
    timeZone,
  });
  return { stored, recalculated, offer: pricedByMonth(term) && recalculated < stored };
}

export function premiumCheckToApi(check: PremiumCheck, scale: number) {
  return {
    stored: check.stored / scale,
    recalculated: check.recalculated / scale,
    offer: check.offer,
  };
}
