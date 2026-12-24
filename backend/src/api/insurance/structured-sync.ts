import { and, type Column, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelectFields } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { rowLock } from '../../db/row-locks';
import type { InsurancePolicy, InsuranceTerm } from '../../db/schema';
import {
  expenses,
  insuranceCoverages,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
} from '../../db/schema';
import type { PaymentPlan } from '../../db/types';

const TWO_PAY_MIN_SECONDS = 200 * 86400;

export function paymentPlanFor(
  frequency: string | null,
  startDate: Date,
  endDate: Date
): PaymentPlan | null {
  switch ((frequency ?? '').replace(/^ +| +$/g, '').toLowerCase()) {
    case 'monthly':
      return 'monthly';
    case 'quarterly':
      return 'quarterly';
    case 'annual':
    case 'one-time':
      return 'full';
    case 'semi-annual':
      return (endDate.getTime() - startDate.getTime()) / 1000 > TWO_PAY_MIN_SECONDS
        ? 'two_pay'
        : 'full';
    default:
      return null;
  }
}

const POLICY_FIELDS = ['policyNumber', 'agentName', 'agentPhone', 'agentEmail'] as const;

function newestFirst(terms: InsuranceTerm[]): InsuranceTerm[] {
  return [...terms].sort((a, b) => {
    const byEnd = b.endDate.getTime() - a.endDate.getTime();
    if (byEnd !== 0) return byEnd;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  });
}

export function policyFields(terms: InsuranceTerm[]) {
  const ordered = newestFirst(terms);
  return Object.fromEntries(
    POLICY_FIELDS.map((field) => [
      field,
      ordered.find((t) => (t[field] ?? '') !== '')?.[field] ?? null,
    ])
  ) as Record<(typeof POLICY_FIELDS)[number], string | null>;
}

async function premiumsByTerm(db: AppHandle, termIds: string[], userId: string) {
  if (termIds.length === 0) return [];
  const rows = await db
    .select({
      termId: expenses.sourceId,
      vehicleId: expenses.vehicleId,
      amount: sql<number | string>`sum(${expenses.expenseAmount})`,
    })
    .from(expenses)
    .where(
      and(
        eq(expenses.sourceType, 'insurance_term'),
        inArray(expenses.sourceId, termIds),
        eq(expenses.userId, userId)
      )
    )
    .groupBy(expenses.sourceId, expenses.vehicleId);
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

export function termValues(
  term: InsuranceTerm,
  premiums: { termId: string | null; amount: number }[],
  policyNumber: string | null
) {
  const own = premiums.filter((p) => p.termId === term.id);
  const number = term.policyNumber ?? '';
  return {
    premiumTotal: own.length > 0 ? own.reduce((sum, p) => sum + p.amount, 0) : term.totalCost,
    paymentPlan: paymentPlanFor(term.premiumFrequency, term.startDate, term.endDate),
    firstDueDate: term.startDate,
    coverageNotes: term.coverageDescription,
    policyNumberOverride: number !== '' && number !== policyNumber ? number : null,
  };
}

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date || b instanceof Date
    ? (a as Date | null)?.getTime() === (b as Date | null)?.getTime()
    : (a ?? null) === (b ?? null);

export function changed<T extends Record<string, unknown>>(row: Record<string, unknown>, next: T) {
  return Object.entries(next).some(([key, value]) => !sameValue(row[key], value));
}

export type LegacyRow = { id: string; deductible: number | null; limitAmount: number | null };

async function currentRows(db: AppHandle, termIds: string[]) {
  if (termIds.length === 0) return { legacy: [], shares: [] };
  const [legacy, shares] = await Promise.all([
    db
      .select({
        id: insuranceCoverages.id,
        deductible: insuranceCoverages.deductible,
        limitAmount: insuranceCoverages.limitAmount,
        fromBefore: insuranceCoverages.fromBefore,
      })
      .from(insuranceCoverages)
      .where(
        and(inArray(insuranceCoverages.termId, termIds), eq(insuranceCoverages.code, 'other'))
      ),
    db
      .select({
        termId: insuranceTermVehicles.termId,
        vehicleId: insuranceTermVehicles.vehicleId,
        premiumAmount: insuranceTermVehicles.premiumAmount,
      })
      .from(insuranceTermVehicles)
      .where(inArray(insuranceTermVehicles.termId, termIds)),
  ]);
  return { legacy, shares };
}

export function legacyInSync(
  rows: (LegacyRow & { fromBefore: boolean })[],
  id: string,
  kind: 'ded' | 'lim',
  value: number | null
) {
  const row = rows.find((r) => r.id === id);
  if (!row) return value === null;
  if (!row.fromBefore) return true;
  return value !== null && (kind === 'ded' ? row.deductible : row.limitAmount) === value;
}

function legacyStillStored(termId: string, stored: Column, value: number): SQL {
  const held = and(eq(insuranceTerms.id, termId), eq(stored, value));
  return sql`exists (select 1 from ${insuranceTerms} where ${held}${rowLock('update')})`;
}

async function syncLegacyCoverage(
  db: AppHandle,
  term: InsuranceTerm,
  kind: 'ded' | 'lim',
  value: number | null,
  rows: (LegacyRow & { fromBefore: boolean })[]
): Promise<void> {
  const id = `legacy-${kind}-${term.id}`;
  if (legacyInSync(rows, id, kind, value)) return;
  if (value === null) {
    await db
      .delete(insuranceCoverages)
      .where(and(eq(insuranceCoverages.id, id), eq(insuranceCoverages.fromBefore, true)));
    return;
  }
  const amount = kind === 'ded' ? { deductible: value } : { limitAmount: value };
  const row = {
    id,
    termId: term.id,
    vehicleId: null,
    code: 'other',
    label: kind === 'ded' ? 'Deductible (from before)' : 'Coverage limit (from before)',
    fromBefore: true,
    createdAt: term.createdAt,
    updatedAt: term.updatedAt,
    ...amount,
  };
  const stored = kind === 'ded' ? insuranceTerms.deductibleAmount : insuranceTerms.coverageLimit;
  await db
    .insert(insuranceCoverages)
    .select(
      (qb) =>
        qb
          .select(insertSelectFields(insuranceCoverages, row))
          .from(insuranceTerms)
          .where(
            and(eq(insuranceTerms.id, term.id), legacyStillStored(term.id, stored, value))
          ) as never
    )
    .onConflictDoUpdate({
      target: insuranceCoverages.id,
      set: amount,
      setWhere: eq(insuranceCoverages.fromBefore, true),
    });
}

const FROM_BEFORE_SUFFIX = ' (from before)';

export async function confirmFromBefore<
  P extends { terms: { coverages: { id: string; label: string | null; fromBefore: boolean }[] }[] },
>(policy: P): Promise<P> {
  const ids = policy.terms.flatMap((t) => t.coverages.filter((c) => c.fromBefore).map((c) => c.id));
  if (ids.length === 0) return policy;
  const now = new Date();
  await appContext()
    .asyncDb.update(insuranceCoverages)
    .set({
      fromBefore: false,
      label: sql`replace(${insuranceCoverages.label}, ${FROM_BEFORE_SUFFIX}, '')`,
      updatedAt: now,
    })
    .where(and(inArray(insuranceCoverages.id, ids), eq(insuranceCoverages.fromBefore, true)));
  const confirmed = (c: P['terms'][number]['coverages'][number]) =>
    c.fromBefore
      ? {
          ...c,
          fromBefore: false,
          label: c.label?.replaceAll(FROM_BEFORE_SUFFIX, '') ?? null,
          updatedAt: now,
        }
      : c;
  return {
    ...policy,
    terms: policy.terms.map((t) => ({ ...t, coverages: t.coverages.map(confirmed) })),
  };
}

type SyncedPolicy = InsurancePolicy & { terms: InsuranceTerm[] };

export async function syncStructuredInsurance(
  policy: SyncedPolicy,
  db: AppHandle = appContext().asyncDb
): Promise<void> {
  const termIds = policy.terms.map((t) => t.id);
  const [premiums, current] = await Promise.all([
    premiumsByTerm(db, termIds, policy.userId),
    currentRows(db, termIds),
  ]);
  const lifted = policyFields(policy.terms);
  await db.transaction(async () => {
    if (changed(policy, lifted)) {
      await db.update(insurancePolicies).set(lifted).where(eq(insurancePolicies.id, policy.id));
    }
    for (const term of policy.terms) {
      const next = termValues(term, premiums, lifted.policyNumber);
      if (changed(term, next)) {
        await db.update(insuranceTerms).set(next).where(eq(insuranceTerms.id, term.id));
      }
      await syncLegacyCoverage(db, term, 'ded', term.deductibleAmount, current.legacy);
      await syncLegacyCoverage(db, term, 'lim', term.coverageLimit, current.legacy);
    }
    for (const link of current.shares) {
      const share = premiums.find(
        (p) => p.termId === link.termId && p.vehicleId === link.vehicleId
      );
      if ((share?.amount ?? null) === link.premiumAmount) continue;
      await db
        .update(insuranceTermVehicles)
        .set({ premiumAmount: share?.amount ?? null })
        .where(
          and(
            eq(insuranceTermVehicles.termId, link.termId),
            eq(insuranceTermVehicles.vehicleId, link.vehicleId)
          )
        );
    }
  });
}
