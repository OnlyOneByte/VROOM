import { createId } from '@paralleldrive/cuid2';
import { and, eq, getTableColumns, type Table } from 'drizzle-orm';
import type { AppHandle } from '../../db/handle';
import {
  insuranceCoverages,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
} from '../../db/schema';
import { ValidationError } from '../../errors';
import { chunk, rowsPerInsert } from '../../utils/chunk';
import { parsedToMinor } from '../../utils/money';
import type { CoverageInput, DiscountInput, DriverInput, TermDetailsInput } from './policy-types';

export const legacyCoverageId = (kind: 'ded' | 'lim', termId: string) => `legacy-${kind}-${termId}`;

const COVERAGE_MONEY = [
  'limitPerPerson',
  'limitPerAccident',
  'limitAmount',
  'limitPerDay',
  'deductible',
] as const;

const toMinor = (value: number | null | undefined, scale: number) =>
  typeof value === 'number' ? parsedToMinor(value, scale) : value;

function coverageFromApi(coverage: CoverageInput, scale: number): CoverageInput {
  const out = { ...coverage };
  for (const field of COVERAGE_MONEY) out[field] = toMinor(coverage[field], scale);
  return out;
}

export function termDetailsFromApi<T extends TermDetailsInput>(term: T, scale: number): T {
  return {
    ...term,
    ...(term.coverages ? { coverages: term.coverages.map((c) => coverageFromApi(c, scale)) } : {}),
    ...(term.discounts
      ? {
          discounts: term.discounts.map((d) => ({ ...d, amount: toMinor(d.amount, scale) })),
        }
      : {}),
  };
}

async function insertRows(tx: AppHandle, table: Table, rows: Record<string, unknown>[]) {
  const perInsert = rowsPerInsert(Object.keys(getTableColumns(table)).length);
  for (const batch of chunk(rows, perInsert)) {
    await tx.insert(table).values(batch as Table['$inferInsert'][]);
  }
}

function driverRows(policyId: string, drivers: DriverInput[], now: Date) {
  return drivers.map((driver, position) => ({
    id: createId(),
    policyId,
    name: driver.name,
    relationship: driver.relationship ?? null,
    excluded: driver.excluded ?? false,
    position,
    createdAt: now,
    updatedAt: now,
  }));
}

export async function insertDrivers(
  tx: AppHandle,
  policyId: string,
  drivers: DriverInput[] | undefined,
  now: Date
): Promise<void> {
  if (!drivers?.length) return;
  await insertRows(tx, insurancePolicyDrivers, driverRows(policyId, drivers, now));
}

export async function replaceDrivers(
  tx: AppHandle,
  policyId: string,
  drivers: DriverInput[] | undefined,
  now: Date
): Promise<void> {
  if (!drivers) return;
  await tx.delete(insurancePolicyDrivers).where(eq(insurancePolicyDrivers.policyId, policyId));
  await insertDrivers(tx, policyId, drivers, now);
}

const NOT_ON_TERM = 'That car is not on this term';

export function assertCoverageCars(
  coverages: CoverageInput[] | undefined,
  vehicleIds: string[]
): void {
  const cars = new Set(vehicleIds);
  if (coverages?.some((c) => c.vehicleId != null && !cars.has(c.vehicleId))) {
    throw new ValidationError(NOT_ON_TERM);
  }
}

function coverageRow(
  termId: string,
  coverage: CoverageInput,
  now: Date,
  kept?: { id: string; createdAt: Date | null }
) {
  return {
    id: kept?.id ?? createId(),
    termId,
    vehicleId: coverage.vehicleId ?? null,
    code: coverage.code,
    label: coverage.label ?? null,
    limitPerPerson: coverage.limitPerPerson ?? null,
    limitPerAccident: coverage.limitPerAccident ?? null,
    limitAmount: coverage.limitAmount ?? null,
    limitPerDay: coverage.limitPerDay ?? null,
    deductible: coverage.deductible ?? null,
    fromBefore: false,
    createdAt: kept?.createdAt ?? now,
    updatedAt: now,
  };
}

function discountRows(termId: string, discounts: DiscountInput[], now: Date) {
  return discounts.map((discount) => ({
    id: createId(),
    termId,
    label: discount.label,
    amount: discount.amount ?? null,
    createdAt: now,
    updatedAt: now,
  }));
}

export async function insertTermDetails(
  tx: AppHandle,
  termId: string,
  details: TermDetailsInput,
  now: Date
): Promise<void> {
  if (details.coverages?.length) {
    await insertRows(
      tx,
      insuranceCoverages,
      details.coverages.map((c) => coverageRow(termId, c, now))
    );
  }
  if (details.discounts?.length) {
    await insertRows(tx, insuranceTermDiscounts, discountRows(termId, details.discounts, now));
  }
}

export interface CoveragePlan {
  rows: ReturnType<typeof coverageRow>[];
  clearedLegacy: { deductibleAmount?: null; coverageLimit?: null };
}

export async function planCoverages(
  tx: AppHandle,
  termId: string,
  coverages: CoverageInput[] | undefined,
  setsLegacy: { deductibleAmount: boolean; coverageLimit: boolean },
  now: Date
): Promise<CoveragePlan | undefined> {
  if (!coverages) return undefined;
  const existing = await tx
    .select({
      id: insuranceCoverages.id,
      createdAt: insuranceCoverages.createdAt,
      fromBefore: insuranceCoverages.fromBefore,
    })
    .from(insuranceCoverages)
    .where(eq(insuranceCoverages.termId, termId));
  const editable = new Map(existing.filter((c) => !c.fromBefore).map((c) => [c.id, c]));
  const rows = coverages.map((coverage) => {
    const kept = coverage.id === undefined ? undefined : editable.get(coverage.id);
    if (coverage.id !== undefined && !kept) {
      throw new ValidationError('That coverage is not one you can edit on this term');
    }
    return coverageRow(termId, coverage, now, kept);
  });
  const keptIds = new Set(rows.map((row) => row.id));
  const dropped = (kind: 'ded' | 'lim') => {
    const id = legacyCoverageId(kind, termId);
    return editable.has(id) && !keptIds.has(id);
  };
  const clearedLegacy: CoveragePlan['clearedLegacy'] = {};
  if (dropped('ded') && !setsLegacy.deductibleAmount) clearedLegacy.deductibleAmount = null;
  if (dropped('lim') && !setsLegacy.coverageLimit) clearedLegacy.coverageLimit = null;
  return { rows, clearedLegacy };
}

export async function replaceTermDetails(
  tx: AppHandle,
  termId: string,
  plan: CoveragePlan | undefined,
  discounts: DiscountInput[] | undefined,
  now: Date
): Promise<void> {
  if (plan) {
    await tx
      .delete(insuranceCoverages)
      .where(and(eq(insuranceCoverages.termId, termId), eq(insuranceCoverages.fromBefore, false)));
    await insertRows(tx, insuranceCoverages, plan.rows);
  }
  if (discounts) {
    await tx.delete(insuranceTermDiscounts).where(eq(insuranceTermDiscounts.termId, termId));
    await insertRows(tx, insuranceTermDiscounts, discountRows(termId, discounts, now));
  }
}
