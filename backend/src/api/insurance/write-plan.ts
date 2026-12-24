import { createId } from '@paralleldrive/cuid2';
import type { SQL } from 'drizzle-orm';
import { CONFIG } from '../../config';
import type { InsurancePolicy, InsuranceTerm, NewExpense } from '../../db/schema';
import { insurancePolicies, insuranceTerms } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { termBillingMonths } from '../../utils/calculations';
import { type TermExpenseParams, termExpenseInputsChanged, termPremium } from './hooks';
import type { CreatePolicyData, CreateTermInput, UpdateTermInput } from './policy-types';
import type { FullPolicy } from './read';
import { type TermEditPricing, termEditPricing } from './term-pricing';
import type { TermSplit } from './term-split';
import {
  applySync,
  type Draft,
  emptyDraft,
  newPremiums,
  type PolicyState,
  placeCars,
  plannedPremium,
  premiumExpenseRows,
  stateOf,
  stored,
  type TermState,
} from './write-model';
import {
  type CoverWithin,
  noChanges,
  type PolicyChanges,
  type Values,
  WRITE_STAMP,
} from './write-statement';

export interface Plan {
  changes: PolicyChanges;
  activeCars: string[];
  unarchivedCoverOf?: string;
  lockedTerms?: string[];
  coverWithin?: CoverWithin;
}

interface Fit {
  startDate: Date;
  endDate: Date;
  vehicleIds: string[];
  timeZone?: string;
}

const LIMITS = CONFIG.validation.insurance;

function overlaps(term: TermState, fit: Fit): boolean {
  return (
    term.cars.some((car) => fit.vehicleIds.includes(car)) &&
    term.term.startDate < fit.endDate &&
    term.term.endDate > fit.startDate
  );
}

function fits(terms: readonly TermState[], raw: Fit, excludeTermId?: string): boolean {
  if (termBillingMonths(raw.startDate, raw.endDate, raw.timeZone) > LIMITS.maxTermMonths) {
    return false;
  }
  if (!excludeTermId && terms.length >= LIMITS.maxTerms) return false;
  if (raw.vehicleIds.length === 0) return true;
  const fit = {
    ...raw,
    ...stored(insuranceTerms, { startDate: raw.startDate, endDate: raw.endDate }),
  };
  return !terms.some((term) => term.term.id !== excludeTermId && overlaps(term, fit));
}

const NEW_TERM_DEFAULTS = {
  status: 'active',
  cancelledOn: null,
  premiumTotal: null,
  paymentPlan: null,
  firstDueDate: null,
  feesTotal: null,
  refundTotal: 0,
  policyNumberOverride: null,
  coverageNotes: null,
} as const;

function newTermValues(policyId: string, term: CreateTermInput, now: Date): Values {
  return {
    id: createId(),
    policyId,
    startDate: term.startDate,
    endDate: term.endDate,
    policyNumber: term.policyNumber ?? null,
    coverageDescription: term.coverageDescription ?? null,
    deductibleAmount: term.deductibleAmount ?? null,
    coverageLimit: term.coverageLimit ?? null,
    agentName: term.agentName ?? null,
    agentPhone: term.agentPhone ?? null,
    agentEmail: term.agentEmail ?? null,
    totalCost: term.totalCost ?? null,
    monthlyCost: term.monthlyCost ?? null,
    premiumFrequency: term.premiumFrequency ?? null,
    paymentAmount: term.paymentAmount ?? null,
    createdAt: now,
    updatedAt: now,
  };
}

function insertTerm(draft: Draft, values: Values, cars: string[], first: number): TermState {
  draft.changes.termInserts.push(values);
  draft.insertedTerms.set(String(values.id), values);
  draft.changes.tvInserts.push(...placeCars(draft, String(values.id), cars, first));
  return {
    term: stored(insuranceTerms, { ...NEW_TERM_DEFAULTS, ...values }) as unknown as InsuranceTerm,
    cars,
    shares: new Map(cars.map((car) => [car, null])),
    legacy: [],
  };
}

function expenseParams(
  policy: { company: string },
  term: InsuranceTerm,
  cars: string[],
  userId: string,
  timeZone: string | undefined
): TermExpenseParams {
  return {
    termId: term.id,
    vehicleIds: cars,
    totalCost: term.totalCost ?? 0,
    monthlyCost: term.monthlyCost,
    startDate: term.startDate,
    endDate: term.endDate,
    carrier: policy.company,
    userId,
    timeZone,
  };
}

const POLICY_DEFAULTS = {
  policyNumber: null,
  agentName: null,
  agentPhone: null,
  agentEmail: null,
} as const;

export interface CreateInput {
  data: CreatePolicyData;
  userId: string;
  timeZone?: string;
  splits: (TermSplit | undefined)[];
  now: Date;
}

export function planCreate(input: CreateInput): Plan | null {
  const { data, userId, timeZone, now } = input;
  const draft = emptyDraft(noChanges());
  const policyValues: Values = {
    id: createId(),
    userId,
    company: data.company,
    isActive: data.isActive !== false,
    notes: data.notes ?? null,
    createdAt: now,
    updatedAt: now,
  };
  draft.changes.policyInsert = policyValues;
  const terms: TermState[] = [];
  let ordinal = 1;
  for (const term of data.terms) {
    const cars = term.vehicleCoverage.vehicleIds;
    if (!fits(terms, { ...term, vehicleIds: cars, timeZone })) return null;
    const values = newTermValues(String(policyValues.id), term, now);
    terms.push(insertTerm(draft, values, cars, ordinal));
    ordinal += cars.length;
  }
  const policy = stored(insurancePolicies, {
    ...POLICY_DEFAULTS,
    ...policyValues,
  }) as unknown as InsurancePolicy;
  const rows = terms.flatMap((t, index) =>
    plannedPremium({
      ...expenseParams(policy, t.term, t.cars, userId, timeZone),
      splitConfig: input.splits[index],
    })
  );
  draft.changes.expenseInserts.push(...rows);
  applySync(draft, { policy, terms, premiums: newPremiums(rows) }, policyValues);
  return {
    changes: draft.changes,
    activeCars: data.terms.flatMap((t) => t.vehicleCoverage.vehicleIds),
  };
}

function bumpedPolicy(draft: Draft, snapshot: FullPolicy, now: Date | SQL): Values {
  const set: Values = { updatedAt: now };
  draft.changes.policyUpdate = { key: { id: snapshot.id }, set };
  return set;
}

function withPolicy(state: PolicyState, set: Values): InsurancePolicy {
  return stored(insurancePolicies, { ...state.policy, ...set });
}

export interface AddTermInput {
  term: CreateTermInput;
  userId: string;
  timeZone?: string;
  splitConfig?: TermSplit;
  now: Date;
}

export function planAddTerm(snapshot: FullPolicy, input: AddTermInput): Plan | null {
  const { term, userId, timeZone, now } = input;
  const cars = term.vehicleCoverage.vehicleIds;
  const state = stateOf(snapshot);
  if (!fits(state.terms, { ...term, vehicleIds: cars, timeZone })) return null;
  const draft = emptyDraft(noChanges());
  const added = insertTerm(draft, newTermValues(snapshot.id, term, now), cars, 1);
  const policySet = bumpedPolicy(draft, snapshot, now);
  const rows = plannedPremium({
    termId: added.term.id,
    vehicleIds: cars,
    totalCost: term.totalCost ?? 0,
    monthlyCost: term.monthlyCost,
    startDate: term.startDate,
    endDate: term.endDate,
    carrier: snapshot.company,
    userId,
    splitConfig: input.splitConfig,
    timeZone,
  });
  draft.changes.expenseInserts.push(...rows);
  const policy = withPolicy(state, { updatedAt: now });
  applySync(
    draft,
    { policy, terms: [...state.terms, added], premiums: [...state.premiums, ...newPremiums(rows)] },
    policySet
  );
  return { changes: draft.changes, activeCars: cars };
}

export interface TermEditInput {
  termId: string;
  updates: UpdateTermInput;
  split?: SplitConfig;
  userId: string;
  scale: number;
  timeZone?: string;
  now: Date;
}

const TERM_FIELDS = [
  'startDate',
  'endDate',
  'policyNumber',
  'coverageDescription',
  'deductibleAmount',
  'coverageLimit',
  'agentName',
  'agentPhone',
  'agentEmail',
  'totalCost',
  'monthlyCost',
  'premiumFrequency',
  'paymentAmount',
] as const;

function termSetFields(updates: UpdateTermInput, now: SQL): Values {
  const set: Values = { updatedAt: now };
  for (const field of TERM_FIELDS) {
    if (updates[field] !== undefined) set[field] = updates[field];
  }
  return set;
}

interface Before extends TermEditPricing {
  previous: TermExpenseParams;
}

function termBefore(snapshot: FullPolicy, current: TermState, input: TermEditInput): Before {
  const { updates, userId, timeZone, scale, split } = input;
  const rows = snapshot.terms.find((t) => t.id === current.term.id)?.premiumRows ?? [];
  const params = expenseParams(snapshot, current.term, current.cars, userId, timeZone);
  const pricing = termEditPricing({ ...params, endDate: current.term.endDate }, rows, {
    updates,
    split,
    scale,
    timeZone,
  });
  return { ...pricing, previous: { ...params, splitConfig: pricing.storedSplit } };
}

function updatedTermFits(
  state: PolicyState,
  current: TermState,
  input: TermEditInput,
  before: Before
) {
  const { updates } = input;
  const startDate = updates.startDate ?? current.term.startDate;
  const endDate = updates.endDate ?? current.term.endDate;
  if (endDate <= startDate) return false;
  const datesOrCars =
    updates.startDate !== undefined || updates.endDate !== undefined || updates.vehicleCoverage;
  if (!datesOrCars) return true;
  return fits(
    state.terms,
    {
      startDate,
      endDate,
      vehicleIds: updates.vehicleCoverage?.vehicleIds ?? current.cars,
      timeZone: before.premium === undefined ? input.timeZone : undefined,
    },
    current.term.id
  );
}

function dropsCoveredCar(snapshot: FullPolicy, termId: string, cars: string[] | undefined) {
  const coverages = snapshot.terms.find((t) => t.id === termId)?.coverages ?? [];
  return cars !== undefined && coverages.some((c) => c.vehicleId && !cars.includes(c.vehicleId));
}

function recoverCars(draft: Draft, current: TermState, cars: string[]): TermState {
  const termId = current.term.id;
  draft.changes.replacedTermRows.push(termId);
  for (const car of current.cars) {
    if (!cars.includes(car)) draft.changes.tvDeletes.push({ termId, vehicleId: car });
  }
  for (const row of placeCars(draft, termId, cars, 1)) {
    const list = current.cars.includes(row.vehicleId)
      ? draft.changes.tvResets
      : draft.changes.tvInserts;
    list.push(row);
  }
  return { ...current, cars, shares: new Map(cars.map((car) => [car, null])) };
}

function replacedPremium(params: TermExpenseParams, before: Before): NewExpense[] | null {
  const expects = termPremium(params) > 0 && params.vehicleIds.length > 0;
  const unchanged = !termExpenseInputsChanged(before.previous, params);
  if (unchanged && expects === before.storedCount > 0) return null;
  const totalCost = termPremium(params);
  return expects ? premiumExpenseRows(params, totalCost) : [];
}

export function planUpdateTerm(snapshot: FullPolicy, input: TermEditInput): Plan | null {
  const state = stateOf(snapshot);
  const current = state.terms.find((t) => t.term.id === input.termId);
  if (!current) return null;
  if (dropsCoveredCar(snapshot, input.termId, input.updates.vehicleCoverage?.vehicleIds)) {
    return null;
  }
  const before = termBefore(snapshot, current, input);
  if (!updatedTermFits(state, current, input, before)) return null;
  const draft = emptyDraft(noChanges());
  draft.changes.stampAfter = { policyId: snapshot.id, termId: current.term.id };
  const set = termSetFields(input.updates, WRITE_STAMP);
  draft.changes.termUpdates.push({ key: { id: current.term.id }, set });
  draft.updatedTerms.set(current.term.id, set);
  const coverage = input.updates.vehicleCoverage?.vehicleIds;
  const placed = coverage ? recoverCars(draft, current, coverage) : current;
  const updated: TermState = {
    ...placed,
    term: stored(insuranceTerms, { ...current.term, ...set }) as InsuranceTerm,
  };
  const policySet = bumpedPolicy(draft, snapshot, WRITE_STAMP);
  const params = {
    ...expenseParams(snapshot, updated.term, updated.cars, input.userId, input.timeZone),
    splitConfig: before.splitConfig,
    premium: before.premium,
  };
  const rows = replacedPremium(params, before);
  const others = state.terms.map((t) => (t.term.id === current.term.id ? updated : t));
  let premiums = state.premiums;
  if (rows) {
    draft.changes.expenseTerms.push(current.term.id);
    draft.changes.expenseInserts.push(...rows);
    premiums = [...premiums.filter((p) => p.termId !== current.term.id), ...newPremiums(rows)];
  }
  applySync(
    draft,
    { policy: withPolicy(state, { updatedAt: input.now }), terms: others, premiums },
    policySet
  );
  return {
    changes: draft.changes,
    activeCars: coverage ?? current.cars,
    unarchivedCoverOf: current.term.id,
  };
}

export function planDeleteTerm(snapshot: FullPolicy, termId: string, now: Date): Plan | null {
  const state = stateOf(snapshot);
  const deleted = state.terms.find((t) => t.term.id === termId);
  if (!deleted) return null;
  const draft = emptyDraft(noChanges());
  draft.changes.termDeletes.push(termId);
  draft.changes.expenseTerms.push(termId);
  draft.changes.stampAfter = { policyId: snapshot.id };
  const policySet = bumpedPolicy(draft, snapshot, WRITE_STAMP);
  applySync(
    draft,
    {
      policy: withPolicy(state, { updatedAt: now }),
      terms: state.terms.filter((t) => t.term.id !== termId),
      premiums: state.premiums.filter((p) => p.termId !== termId),
    },
    policySet
  );
  const rewritten = draft.changes.tvUpdates.map(({ key }) => String(key.vehicleId));
  const cars = [...new Set([...deleted.cars, ...rewritten])];
  return {
    changes: draft.changes,
    activeCars: [],
    lockedTerms: [termId],
    coverWithin: { termId, cars },
  };
}

export function planUpdatePolicy(
  snapshot: FullPolicy,
  data: { company?: string; notes?: string | null; isActive?: boolean },
  now: Date
): Plan {
  const set: Values = { updatedAt: now };
  if (data.company !== undefined) set.company = data.company;
  if (data.notes !== undefined) set.notes = data.notes;
  if (data.isActive !== undefined) set.isActive = data.isActive;
  const changes = noChanges();
  changes.policyUpdate = { key: { id: snapshot.id, userId: snapshot.userId }, set };
  return { changes, activeCars: [] };
}
