type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const DAY_SECONDS = 86_400;
const TWO_PAY_MIN_DAYS = 200;

const PLAN_BY_FREQUENCY: Record<string, string> = {
  monthly: 'monthly',
  quarterly: 'quarterly',
  annual: 'full',
  'one-time': 'full',
};

function amountOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === '' || text === 'null' || text === 'NULL') return null;
  const amount = Number(text);
  return Number.isFinite(amount) ? amount : null;
}

function filled(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function secondsOf(value: unknown): number {
  if (value instanceof Date) return value.getTime() / 1000;
  if (typeof value === 'number') return value;
  return new Date(String(value)).getTime() / 1000;
}

export function paymentPlanFor(frequency: unknown, startDate: unknown, endDate: unknown) {
  const key = String(frequency ?? '')
    .trim()
    .toLowerCase();
  if (key === 'semi-annual') {
    const days = (secondsOf(endDate) - secondsOf(startDate)) / DAY_SECONDS;
    return days > TWO_PAY_MIN_DAYS ? 'two_pay' : 'full';
  }
  return PLAN_BY_FREQUENCY[key] ?? null;
}

function premiumSums(expenses: Row[]) {
  const byTerm = new Map<string, number>();
  const byTermCar = new Map<string, number>();
  for (const row of expenses) {
    if (row.sourceType !== 'insurance_term') continue;
    const amount = amountOf(row.expenseAmount);
    if (amount === null) continue;
    const term = String(row.sourceId);
    const car = `${term}\u0000${row.vehicleId}`;
    byTerm.set(term, (byTerm.get(term) ?? 0) + amount);
    byTermCar.set(car, (byTermCar.get(car) ?? 0) + amount);
  }
  return { byTerm, byTermCar };
}

function byteOrder(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function newestFirst(terms: Row[]): Row[] {
  return [...terms].sort(
    (a, b) => secondsOf(b.endDate) - secondsOf(a.endDate) || byteOrder(String(b.id), String(a.id))
  );
}

const LIFTED = ['policyNumber', 'agentName', 'agentPhone', 'agentEmail'] as const;

function liftedPolicy(policy: Row, terms: Row[]): Row {
  const lifted = Object.fromEntries(
    LIFTED.map((field) => [field, terms.map((t) => filled(t[field])).find(Boolean) ?? null])
  );
  return { ...policy, ...lifted };
}

function legacyCoverages(term: Row): Row[] {
  const base = {
    termId: term.id,
    vehicleId: null,
    code: 'other',
    fromBefore: true,
    createdAt: term.createdAt,
    updatedAt: term.updatedAt,
  };
  const rows: Row[] = [];
  const deductible = amountOf(term.deductibleAmount);
  if (deductible !== null) {
    rows.push({
      ...base,
      id: `legacy-ded-${term.id}`,
      deductible,
      label: 'Deductible (from before)',
    });
  }
  const limit = amountOf(term.coverageLimit);
  if (limit !== null) {
    rows.push({
      ...base,
      id: `legacy-lim-${term.id}`,
      limitAmount: limit,
      label: 'Coverage limit (from before)',
    });
  }
  return rows;
}

export function structuredInsurance(tables: Tables): Tables {
  const terms = tables.insuranceTerms ?? [];
  if (terms.length === 0 && (tables.insurance ?? []).length === 0) return tables;
  const { byTerm, byTermCar } = premiumSums(tables.expenses ?? []);
  const termsByPolicy = new Map<string, Row[]>();
  for (const term of newestFirst(terms)) {
    const policy = String(term.policyId);
    termsByPolicy.set(policy, [...(termsByPolicy.get(policy) ?? []), term]);
  }
  const policies = (tables.insurance ?? []).map((policy) =>
    liftedPolicy(policy, termsByPolicy.get(String(policy.id)) ?? [])
  );
  const policyNumber = new Map(policies.map((p) => [String(p.id), p.policyNumber]));
  const upgradedTerms = terms.map((term) => {
    const own = filled(term.policyNumber);
    return {
      ...term,
      premiumTotal: byTerm.get(String(term.id)) ?? amountOf(term.totalCost),
      paymentPlan: paymentPlanFor(term.premiumFrequency, term.startDate, term.endDate),
      firstDueDate: term.startDate,
      coverageNotes: term.coverageDescription ?? null,
      policyNumberOverride:
        own !== null && own !== policyNumber.get(String(term.policyId)) ? own : null,
    };
  });
  const termVehicles = (tables.insuranceTermVehicles ?? []).map((row) => ({
    ...row,
    premiumAmount: byTermCar.get(`${row.termId}\u0000${row.vehicleId}`) ?? null,
  }));
  return {
    ...tables,
    insurance: policies,
    insuranceTerms: upgradedTerms,
    insuranceTermVehicles: termVehicles,
    insuranceCoverages: terms.flatMap(legacyCoverages),
  };
}
