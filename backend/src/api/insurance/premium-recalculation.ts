import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../errors';
import { termBillingMonths } from '../../utils/calculations';
import { expenseDollarsToCents, parsedToMinor } from '../../utils/money';
import { isValidTimeZone } from '../../utils/time-zone';
import { type AuditEntry, auditRow } from '../audit/audit-log';
import { expenseSplitService } from '../expenses/split-service';
import type { FullPolicy, FullTerm } from './read';
import { percentagesFrom } from './term-split';
import type { Plan } from './write-plan';
import { noChanges, WRITE_STAMP } from './write-statement';

const requiredTimeZone = z.string().max(64).refine(isValidTimeZone, 'Unknown time zone');

export const recalculationQuery = z.object({ timeZone: requiredTimeZone });

const premiumAmount = expenseDollarsToCents((n) => n.nonnegative());

export const confirmRecalculationRequest = z.object({
  timeZone: requiredTimeZone,
  revision: z.string().min(1).max(128),
  storedPremium: premiumAmount,
  recalculatedPremium: premiumAmount,
});

export type ConfirmedRecalculation = z.infer<typeof confirmRecalculationRequest>;

export interface ShareRepair {
  vehicleId: string;
  stored: number;
  recalculated: number;
  groupTotal: number | null;
}

export interface PremiumRepair {
  termId: string;
  stored: number;
  recalculated: number;
  shares: ShareRepair[];
  revision: string;
}

type PremiumRows = FullTerm['premiumRows'];

function coveredCars(term: FullTerm): string[] {
  return [...term.vehicles].sort((a, b) => a.position - b.position).map((v) => v.vehicleId);
}

function oneRowPerCar(rows: PremiumRows, cars: readonly string[]): boolean {
  const rowCars = new Set(rows.map((row) => row.vehicleId));
  return (
    cars.length > 0 &&
    rows.length === cars.length &&
    rowCars.size === cars.length &&
    cars.every((car) => rowCars.has(car))
  );
}

function oneConsistentGroup(rows: PremiumRows, stored: number): boolean {
  const method = rows[0]?.splitMethod ?? null;
  return rows.every(
    (row) =>
      (row.splitMethod ?? null) === method && (row.groupTotal === null || row.groupTotal === stored)
  );
}

function repairedAmounts(rows: PremiumRows, cars: string[], stored: number, total: number) {
  const method = rows[0]?.splitMethod ?? null;
  if (method === null || method === 'even') {
    return expenseSplitService.computeAllocations({ method: 'even', vehicleIds: cars }, total);
  }
  const byCar = [...rows].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
  return expenseSplitService.computeAllocations(
    { method: 'percentage', allocations: percentagesFrom(byCar, stored) },
    total
  );
}

function revisionOf(term: FullTerm, cars: string[], timeZone: string): string {
  const rows = [...term.premiumRows].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
  const state = [
    term.id,
    timeZone,
    term.updatedAt?.getTime() ?? null,
    term.startDate.getTime(),
    term.endDate.getTime(),
    term.totalCost,
    term.monthlyCost,
    term.premiumTotal,
    cars.map((car) => [car, term.vehicles.find((v) => v.vehicleId === car)?.premiumAmount ?? null]),
    rows.map((row) => [row.vehicleId, row.expenseAmount, row.splitMethod, row.groupTotal]),
  ];
  return createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 32);
}

export function premiumRepair(term: FullTerm, timeZone: string): PremiumRepair | null {
  const monthly = term.monthlyCost ?? 0;
  if ((term.totalCost ?? 0) > 0 || monthly <= 0) return null;
  const cars = coveredCars(term);
  const rows = term.premiumRows;
  if (!oneRowPerCar(rows, cars)) return null;
  const stored = rows.reduce((sum, row) => sum + row.expenseAmount, 0);
  if (!oneConsistentGroup(rows, stored)) return null;
  const savedBeforeTheZoneFix = monthly * termBillingMonths(term.startDate, term.endDate);
  const recalculated = monthly * termBillingMonths(term.startDate, term.endDate, timeZone);
  if (stored !== savedBeforeTheZoneFix || recalculated >= stored) return null;
  const amounts = repairedAmounts(rows, cars, stored, recalculated);
  const shares = cars.map((vehicleId) => {
    const row = rows.find((r) => r.vehicleId === vehicleId) as PremiumRows[number];
    return {
      vehicleId,
      stored: row.expenseAmount,
      recalculated: amounts.find((a) => a.vehicleId === vehicleId)?.amount ?? 0,
      groupTotal: row.groupTotal,
    };
  });
  return {
    termId: term.id,
    stored,
    recalculated,
    shares,
    revision: revisionOf(term, cars, timeZone),
  };
}

export function policyRecalculations(policy: FullPolicy, scale: number, timeZone: string) {
  return policy.terms.flatMap((term) => {
    const repair = premiumRepair(term, timeZone);
    if (!repair) return [];
    return [
      {
        termId: repair.termId,
        revision: repair.revision,
        storedPremium: repair.stored / scale,
        recalculatedPremium: repair.recalculated / scale,
        shares: repair.shares.map((share) => ({
          vehicleId: share.vehicleId,
          storedPremium: share.stored / scale,
          recalculatedPremium: share.recalculated / scale,
        })),
      },
    ];
  });
}

const STALE_RECALCULATION =
  "This term's premium changed since you checked it. Check the recalculation again.";

export const staleRecalculation = () => new ConflictError(STALE_RECALCULATION);

export function confirmedRepair(
  policy: FullPolicy,
  termId: string,
  confirmed: ConfirmedRecalculation,
  scale: number
): PremiumRepair {
  const storedPremium = parsedToMinor(confirmed.storedPremium, scale);
  const recalculatedPremium = parsedToMinor(confirmed.recalculatedPremium, scale);
  const term = policy.terms.find((t) => t.id === termId);
  if (!term) throw new NotFoundError('Term');
  const repair = premiumRepair(term, confirmed.timeZone);
  const same =
    repair !== null &&
    repair.revision === confirmed.revision &&
    repair.stored === storedPremium &&
    repair.recalculated === recalculatedPremium;
  if (!same) throw staleRecalculation();
  return repair;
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

export function planPremiumRepair(
  policy: FullPolicy,
  repair: PremiumRepair,
  userId: string,
  now: Date
): Plan {
  const changes = noChanges();
  const { termId } = repair;
  changes.stampAfter = { policyId: policy.id, termId };
  changes.policyUpdate = { key: { id: policy.id }, set: { updatedAt: WRITE_STAMP } };
  changes.termUpdates.push({
    key: { id: termId, policyId: policy.id },
    set: { premiumTotal: repair.recalculated, updatedAt: WRITE_STAMP },
  });
  for (const share of repair.shares) {
    changes.tvUpdates.push({
      key: { termId, vehicleId: share.vehicleId },
      set: { premiumAmount: share.recalculated },
    });
    changes.expenseUpdates.push({
      key: {
        sourceType: 'insurance_term',
        sourceId: termId,
        vehicleId: share.vehicleId,
        userId,
        expenseAmount: share.stored,
      },
      set: {
        expenseAmount: share.recalculated,
        groupTotal: share.groupTotal === null ? null : repair.recalculated,
        updatedAt: now,
      },
    });
  }
  changes.audit = auditRow(recalculationAudit(userId, policy.id, termId));
  const cars = repair.shares.map((share) => share.vehicleId);
  return { changes, activeCars: cars, unarchivedCoverOf: termId, lockedTerms: [termId] };
}
