import { createId } from '@paralleldrive/cuid2';
import { getTableColumns, type Table } from 'drizzle-orm';
import type { InsurancePolicy, InsuranceTerm, NewExpense } from '../../db/schema';
import { expenseSplitService } from '../expenses/split-service';
import { effectiveTermCost, type TermExpenseParams } from './hooks';
import type { FullPolicy, Item } from './read';
import { changed, type LegacyRow, legacyInSync, policyFields, termValues } from './structured-sync';
import type { KeyedSet, PolicyChanges, TermVehicleRow, Values } from './write-statement';

export function stored<T extends object>(table: Table, values: T): T {
  const columns = getTableColumns(table);
  const out: Record<string, unknown> = { ...(values as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    const column = columns[key];
    if (column && value instanceof Date) {
      out[key] = column.mapFromDriverValue(column.mapToDriverValue(value));
    }
  }
  return out as T;
}

type Legacy = LegacyRow & { fromBefore: boolean };

export interface TermState {
  term: InsuranceTerm;
  cars: string[];
  shares: Map<string, number | null>;
  legacy: Legacy[];
}

export interface PremiumShare {
  termId: string;
  vehicleId: string;
  amount: number;
}

export interface PolicyState {
  policy: InsurancePolicy;
  terms: TermState[];
  premiums: PremiumShare[];
}

export interface Draft {
  changes: PolicyChanges;
  insertedTerms: Map<string, Values>;
  updatedTerms: Map<string, Values>;
  placedCars: Map<string, TermVehicleRow>;
}

export const carKey = (termId: string, vehicleId: string) => `${termId}|${vehicleId}`;

export function legacyRowsOf(coverages: FullPolicy['terms'][number]['coverages']): Legacy[] {
  return coverages
    .filter((coverage) => coverage.code === 'other')
    .map(({ id, deductible, limitAmount, fromBefore }) => ({
      id,
      deductible,
      limitAmount,
      fromBefore,
    }));
}

export function stateOf(policy: FullPolicy): PolicyState {
  return {
    policy: policyRow(policy),
    terms: policy.terms.map((term) => ({
      term: termRow(term),
      cars: term.vehicles.map((car) => car.vehicleId),
      shares: new Map(term.vehicles.map((car) => [car.vehicleId, car.premiumAmount])),
      legacy: legacyRowsOf(term.coverages),
    })),
    premiums: policy.terms.flatMap((term) =>
      term.premiumRows.map((row) => ({
        termId: term.id,
        vehicleId: row.vehicleId,
        amount: row.expenseAmount,
      }))
    ),
  };
}

function policyRow(policy: FullPolicy): InsurancePolicy {
  const {
    terms: _terms,
    termVehicleCoverage: _tvc,
    vehicleIds: _ids,
    drivers: _d,
    ...row
  } = policy;
  return row;
}

function termRow(term: FullPolicy['terms'][number]): InsuranceTerm {
  const { vehicles: _v, coverages: _c, discounts: _d, premiumRows: _p, ...row } = term;
  return row;
}

export function premiumExpenseRows(params: TermExpenseParams, totalCost: number): NewExpense[] {
  const { termId, vehicleIds, startDate, carrier, userId } = params;
  const splitConfig = params.splitConfig ?? { method: 'even' as const, vehicleIds };
  return expenseSplitService.siblingRows({
    groupId: createId(),
    userId,
    createdBy: null,
    splitMethod: splitConfig.method,
    groupTotal: totalCost,
    allocations: expenseSplitService.computeAllocations(splitConfig, totalCost),
    category: 'financial',
    date: startDate,
    tags: ['insurance'],
    description: carrier ? `Insurance premium, ${carrier}` : 'Insurance premium',
    sourceType: 'insurance_term',
    sourceId: termId,
  });
}

export function newPremiums(rows: readonly NewExpense[]): PremiumShare[] {
  return rows.map((row) => ({
    termId: row.sourceId as string,
    vehicleId: row.vehicleId,
    amount: row.expenseAmount as number,
  }));
}

export function plannedPremium(params: TermExpenseParams): NewExpense[] {
  const totalCost = effectiveTermCost(params);
  if (totalCost <= 0 || params.vehicleIds.length === 0) return [];
  return premiumExpenseRows(params, totalCost);
}

function premiumSums(premiums: readonly PremiumShare[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const share of premiums) {
    const key = carKey(share.termId, share.vehicleId);
    sums.set(key, (sums.get(key) ?? 0) + share.amount);
  }
  return sums;
}

function setTerm(draft: Draft, termId: string, set: Values): void {
  const inserted = draft.insertedTerms.get(termId);
  if (inserted) {
    Object.assign(inserted, set);
    return;
  }
  const updated = draft.updatedTerms.get(termId);
  if (updated) {
    Object.assign(updated, set);
    return;
  }
  const fresh = { ...set };
  draft.updatedTerms.set(termId, fresh);
  draft.changes.termUpdates.push({ key: { id: termId }, set: fresh });
}

function setShare(draft: Draft, termId: string, vehicleId: string, amount: number | null): void {
  const placed = draft.placedCars.get(carKey(termId, vehicleId));
  if (placed) {
    placed.premiumAmount = amount;
    return;
  }
  draft.changes.tvUpdates.push({ key: { termId, vehicleId }, set: { premiumAmount: amount } });
}

const LEGACY_LABEL = {
  ded: 'Deductible (from before)',
  lim: 'Coverage limit (from before)',
} as const;

function syncLegacy(
  draft: Draft,
  term: InsuranceTerm,
  kind: 'ded' | 'lim',
  rows: readonly Legacy[]
): void {
  const value = kind === 'ded' ? term.deductibleAmount : term.coverageLimit;
  const id = `legacy-${kind}-${term.id}`;
  if (legacyInSync([...rows], id, kind, value)) return;
  if (value === null) {
    draft.changes.covDeletes.push(id);
    return;
  }
  const amount = kind === 'ded' ? { deductible: value } : { limitAmount: value };
  if (rows.some((row) => row.id === id)) {
    draft.changes.covUpdates.push({ key: { id }, set: amount });
    return;
  }
  draft.changes.covInserts.push({
    id,
    termId: term.id,
    vehicleId: null,
    code: 'other',
    label: LEGACY_LABEL[kind],
    fromBefore: true,
    createdAt: term.createdAt,
    updatedAt: term.updatedAt,
    ...amount,
  });
}

export function applySync(draft: Draft, state: PolicyState, policySet: KeyedSet | Values): void {
  const terms = state.terms.map((t) => t.term);
  const lifted = policyFields(terms);
  if (changed(state.policy, lifted)) Object.assign(policySet, lifted);
  const premiums = state.premiums.map((p) => ({ termId: p.termId, amount: p.amount }));
  const sums = premiumSums(state.premiums);
  for (const { term, legacy } of state.terms) {
    const next = termValues(term, premiums, lifted.policyNumber);
    if (changed(term, next)) setTerm(draft, term.id, next);
    syncLegacy(draft, term, 'ded', legacy);
    syncLegacy(draft, term, 'lim', legacy);
  }
  for (const { term, cars, shares } of state.terms) {
    for (const car of cars) {
      const share = sums.get(carKey(term.id, car)) ?? null;
      if (share !== (shares.get(car) ?? null)) setShare(draft, term.id, car, share);
    }
  }
}

export function emptyDraft(changes: PolicyChanges): Draft {
  return { changes, insertedTerms: new Map(), updatedTerms: new Map(), placedCars: new Map() };
}

export function placeCars(draft: Draft, termId: string, cars: readonly string[], first: number) {
  return cars.map((vehicleId, i) => {
    const row = { termId, vehicleId, premiumAmount: null, ordinal: first + i };
    draft.placedCars.set(carKey(termId, vehicleId), row);
    return row;
  });
}

function keyOfItem(item: Item): string | null {
  const row = item.row;
  switch (item.kind) {
    case 'tv':
      return carKey(String(row.termId), String(row.vehicleId));
    case 'cur':
      return String(row.userId);
    case 'prem':
      return null;
    default:
      return String(row.id);
  }
}

const TERM_CHILDREN = new Set(['tv', 'cov', 'disc']);

function removedBy(changes: PolicyChanges) {
  const terms = new Set(changes.termDeletes);
  const premiumTerms = new Set([...changes.expenseTerms, ...changes.termDeletes]);
  const cars = new Set(
    changes.tvDeletes.map((key) => carKey(String(key.termId), String(key.vehicleId)))
  );
  const coverages = new Set(changes.covDeletes);
  const repriced = new Set(
    changes.expenseUpdates.map(({ key }) => carKey(String(key.sourceId), String(key.vehicleId)))
  );
  return (item: Item): boolean => {
    const row = item.row;
    if (item.kind === 'term') return terms.has(String(row.id));
    if (TERM_CHILDREN.has(item.kind) && terms.has(String(row.termId))) return true;
    if (item.kind === 'prem') {
      return (
        premiumTerms.has(String(row.sourceId)) ||
        repriced.has(carKey(String(row.sourceId), String(row.vehicleId)))
      );
    }
    if (item.kind === 'tv') return cars.has(keyOfItem(item) ?? '');
    if (item.kind === 'cov') return coverages.has(String(row.id));
    return false;
  };
}

export function mergeItems(
  snapshot: readonly Item[],
  written: readonly Item[],
  changes: PolicyChanges
): Item[] {
  const replaced = new Set(
    written.flatMap((item) => {
      const key = keyOfItem(item);
      return key === null ? [] : [`${item.kind}:${key}`];
    })
  );
  const removed = removedBy(changes);
  const kept = snapshot.filter((item) => {
    if (removed(item)) return false;
    const key = keyOfItem(item);
    return key === null || !replaced.has(`${item.kind}:${key}`);
  });
  return [...kept, ...written];
}
