import { z } from 'zod';
import { ConflictError } from '../../errors';
import { knownTimeZoneOrNone } from '../../utils/validation';
import { type AuditEntry, auditRow } from '../audit/audit-log';
import { effectiveTermCost, vehicleIdsForTerm } from './hooks';
import type { FullPolicy } from './read';

interface PricedTerm {
  totalCost: number | null;
  monthlyCost: number | null;
  startDate: Date;
  endDate: Date;
}

interface PremiumPair {
  stored: number;
  recalculated: number;
}

export const confirmRecalculationRequest = z.object({
  timeZone: knownTimeZoneOrNone,
  storedPremium: z.number().finite().nonnegative(),
  recalculatedPremium: z.number().finite().nonnegative(),
});

export type ConfirmedRecalculation = z.infer<typeof confirmRecalculationRequest>;

export function premiumRecalculation(
  term: PricedTerm,
  premiumRows: readonly { expenseAmount: number }[],
  cars: readonly string[],
  timeZone: string | undefined
): PremiumPair | null {
  if (premiumRows.length === 0 || cars.length === 0) return null;
  const stored = premiumRows.reduce((sum, row) => sum + row.expenseAmount, 0);
  const recalculated = effectiveTermCost({
    totalCost: term.totalCost ?? 0,
    monthlyCost: term.monthlyCost,
    startDate: term.startDate,
    endDate: term.endDate,
    timeZone,
  });
  return stored === recalculated ? null : { stored, recalculated };
}

export function policyRecalculations(
  policy: FullPolicy,
  scale: number,
  timeZone: string | undefined
) {
  return policy.terms.flatMap((term) => {
    const cars = vehicleIdsForTerm(policy.termVehicleCoverage, term.id);
    const pair = premiumRecalculation(term, term.premiumRows, cars, timeZone);
    if (!pair) return [];
    return [
      {
        termId: term.id,
        storedPremium: pair.stored / scale,
        recalculatedPremium: pair.recalculated / scale,
      },
    ];
  });
}

const STALE_RECALCULATION =
  "This term's premium no longer matches what you confirmed. Check the recalculation again.";

export function requireConfirmedPair(
  pair: PremiumPair | null,
  confirmed: ConfirmedRecalculation,
  scale: number
): void {
  const seen = (value: number) => Math.round(value * scale);
  const same =
    pair !== null &&
    seen(confirmed.storedPremium) === pair.stored &&
    seen(confirmed.recalculatedPremium) === pair.recalculated;
  if (!same) throw new ConflictError(STALE_RECALCULATION);
}

export function recalculationAudit(userId: string, policyId: string, termId: string): AuditEntry {
  return {
    action: 'insurance.premium_recalculated',
    actorUserId: userId,
    targetType: 'insurance_term',
    targetId: termId,
    details: { policyId },
  };
}

export const recalculationAuditRow = (userId: string, policyId: string, termId: string) =>
  auditRow(recalculationAudit(userId, policyId, termId));
