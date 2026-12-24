import { type Column, getTableColumns, getTableName, type SQL, sql, type Table } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertionOrder, rawAll, typed } from '../../db/dialect';
import type { InsurancePolicy, InsuranceTerm } from '../../db/schema';
import {
  expenses,
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
} from '../../db/schema';
import { minorUnitScale } from '../../utils/money';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { TermCoverageRow } from './repository';

export type InsuranceCoverage = typeof insuranceCoverages.$inferSelect;
export type InsurancePolicyDriver = typeof insurancePolicyDrivers.$inferSelect;
export type InsuranceTermDiscount = typeof insuranceTermDiscounts.$inferSelect;
export type InsuranceTermVehicle = typeof insuranceTermVehicles.$inferSelect;
export interface PremiumRow {
  sourceId: string | null;
  vehicleId: string;
  expenseAmount: number;
  splitMethod: string | null;
  groupTotal: number | null;
}

export interface FullTerm extends InsuranceTerm {
  vehicles: InsuranceTermVehicle[];
  coverages: InsuranceCoverage[];
  discounts: InsuranceTermDiscount[];
  premiumRows: PremiumRow[];
}

export interface FullPolicy extends InsurancePolicy {
  terms: FullTerm[];
  termVehicleCoverage: TermCoverageRow[];
  vehicleIds: string[];
  drivers: InsurancePolicyDriver[];
}

export type PolicyScope =
  | { userId: string }
  | { policyId: string }
  | { policyId: string; userId: string }
  | { vehicleId: string };

type Cells = [string, Column][];
const tableCells = (table: Table): Cells => Object.entries(getTableColumns(table));
const PREMIUM_CELLS: Cells = [
  ['sourceId', expenses.sourceId],
  ['vehicleId', expenses.vehicleId],
  ['expenseAmount', expenses.expenseAmount],
  ['splitMethod', expenses.splitMethod],
  ['groupTotal', expenses.groupTotal],
];
const CURRENCY_CELLS: Cells = [
  ['userId', userPreferences.userId],
  ['currencyUnit', userPreferences.currencyUnit],
];

const BLOCKS = {
  pol: tableCells(insurancePolicies),
  term: tableCells(insuranceTerms),
  tv: tableCells(insuranceTermVehicles),
  cov: tableCells(insuranceCoverages),
  drv: tableCells(insurancePolicyDrivers),
  disc: tableCells(insuranceTermDiscounts),
  prem: PREMIUM_CELLS,
  cur: CURRENCY_CELLS,
} as const;
type Kind = keyof typeof BLOCKS;
const KINDS = Object.keys(BLOCKS) as Kind[];

const typedNull = (column: Column): SQL => typed(sql.raw('null'), column);

function selectList(kind: Kind, order: SQL): SQL {
  let index = 0;
  const cells = KINDS.flatMap((block) =>
    BLOCKS[block].map(([, column]) => {
      const cell = block === kind ? sql`${column}` : typedNull(column);
      return sql`${cell} as ${sql.raw(`c${index++}`)}`;
    })
  );
  return sql.join([sql.raw(`'${kind}' as k`), sql`${order} as o`, ...cells], sql`, `);
}

function decode(kind: Kind, row: Record<string, unknown>): Record<string, unknown> {
  let offset = 0;
  for (const block of KINDS) {
    if (block === kind) break;
    offset += BLOCKS[block].length;
  }
  return Object.fromEntries(
    BLOCKS[kind].map(([name, column], i) => {
      const raw = row[`c${offset + i}`];
      return [name, raw === null || raw === undefined ? null : column.mapFromDriverValue(raw)];
    })
  );
}

function policyIdsIn(scope: PolicyScope): SQL {
  if ('policyId' in scope && 'userId' in scope) {
    return sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${insurancePolicies.id} = ${scope.policyId} and ${insurancePolicies.userId} = ${scope.userId}`;
  }
  if ('userId' in scope) {
    return sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${insurancePolicies.userId} = ${scope.userId}`;
  }
  if ('policyId' in scope) return sql`select cast(${scope.policyId} as text)`;
  return sql`select ${insuranceTerms.policyId} from ${insuranceTerms} inner join ${insuranceTermVehicles} on ${insuranceTermVehicles.termId} = ${insuranceTerms.id} where ${insuranceTermVehicles.vehicleId} = ${scope.vehicleId}`;
}

export type WrittenKind = 'pol' | 'term' | 'cov' | 'drv' | 'disc';
export type Replaced = Partial<Record<WrittenKind, SQL>>;

const WRITTEN_TABLES: Record<WrittenKind, Table> = {
  pol: insurancePolicies,
  term: insuranceTerms,
  cov: insuranceCoverages,
  drv: insurancePolicyDrivers,
  disc: insuranceTermDiscounts,
};

const orderOf = (kind: Kind): SQL =>
  kind === 'term'
    ? insertionOrder(insuranceTerms, insuranceTerms.id)
    : typedNull(insuranceTerms.id);

export function writtenRows(kind: WrittenKind, written: string): SQL {
  const table = sql.identifier(getTableName(WRITTEN_TABLES[kind]));
  return sql`select ${selectList(kind, orderOf(kind))} from ${sql.identifier(written)} as ${table}`;
}

export function policiesStatement(scope: PolicyScope, replaced: Replaced = {}): SQL {
  const kept = (kind: WrittenKind, where: SQL) => {
    const gone = replaced[kind];
    return gone ? sql`${where} and not (${gone})` : where;
  };
  const policyIds = policyIdsIn(scope);
  const termIds = sql`select ${insuranceTerms.id} from ${insuranceTerms} where ${insuranceTerms.policyId} in (${policyIds})`;
  const owners =
    'userId' in scope
      ? sql`select cast(${scope.userId} as text)`
      : sql`select ${insurancePolicies.userId} from ${insurancePolicies} where ${insurancePolicies.id} in (${policyIds})`;
  const none = orderOf('pol');
  const parts = [
    sql`select ${selectList('pol', none)} from ${insurancePolicies} where ${kept('pol', sql`${insurancePolicies.id} in (${policyIds})`)}`,
    sql`select ${selectList('term', orderOf('term'))} from ${insuranceTerms} where ${kept('term', sql`${insuranceTerms.policyId} in (${policyIds})`)}`,
    sql`select ${selectList('tv', none)} from ${insuranceTermVehicles} where ${insuranceTermVehicles.termId} in (${termIds})`,
    sql`select ${selectList('cov', none)} from ${insuranceCoverages} where ${kept('cov', sql`${insuranceCoverages.termId} in (${termIds})`)}`,
    sql`select ${selectList('drv', none)} from ${insurancePolicyDrivers} where ${kept('drv', sql`${insurancePolicyDrivers.policyId} in (${policyIds})`)}`,
    sql`select ${selectList('disc', none)} from ${insuranceTermDiscounts} where ${kept('disc', sql`${insuranceTermDiscounts.termId} in (${termIds})`)}`,
    sql`select ${selectList('prem', none)} from ${expenses} inner join ${insuranceTerms} on ${insuranceTerms.id} = ${expenses.sourceId} inner join ${insurancePolicies} on ${insurancePolicies.id} = ${insuranceTerms.policyId} where ${expenses.sourceType} = 'insurance_term' and ${expenses.userId} = ${insurancePolicies.userId} and ${insuranceTerms.id} in (${termIds})`,
    sql`select ${selectList('cur', none)} from ${userPreferences} where ${userPreferences.userId} in (${owners})`,
  ];
  return sql.join(parts, sql` union all `);
}

const byNumber = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));

function newestFirst(a: { term: InsuranceTerm; order: unknown }, b: typeof a): number {
  return b.term.endDate.getTime() - a.term.endDate.getTime() || byNumber(b.order, a.order);
}

export function assemblePolicies(rows: Record<string, unknown>[]) {
  const of = <T>(kind: Kind) =>
    rows
      .filter((row) => row.k === kind)
      .map((row) => ({ row: decode(kind, row) as T, order: row.o }));
  const groupBy = <T>(items: T[], key: (item: T) => string) => {
    const map = new Map<string, T[]>();
    for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
    return map;
  };
  const vehicles = groupBy(
    of<InsuranceTermVehicle>('tv')
      .map((x) => x.row)
      .sort((a, b) => a.position - b.position),
    (v) => v.termId
  );
  const coverages = groupBy(
    of<InsuranceCoverage>('cov')
      .map((x) => x.row)
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    (c) => c.termId
  );
  const discounts = groupBy(
    of<InsuranceTermDiscount>('disc')
      .map((x) => x.row)
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    (d) => d.termId
  );
  const premiums = groupBy(
    of<PremiumRow>('prem')
      .map((x) => x.row)
      .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
    (p) => String(p.sourceId)
  );
  const drivers = groupBy(
    of<InsurancePolicyDriver>('drv')
      .map((x) => x.row)
      .sort((a, b) => a.position - b.position),
    (d) => d.policyId
  );
  const terms = groupBy(
    of<InsuranceTerm>('term')
      .map(({ row, order }) => ({ term: row, order }))
      .sort(newestFirst)
      .map(({ term }) => ({
        ...term,
        vehicles: vehicles.get(term.id) ?? [],
        coverages: coverages.get(term.id) ?? [],
        discounts: discounts.get(term.id) ?? [],
        premiumRows: premiums.get(term.id) ?? [],
      })),
    (t) => t.policyId
  );
  const policies: FullPolicy[] = of<InsurancePolicy>('pol').map(({ row }) => {
    const policyTerms = terms.get(row.id) ?? [];
    const termVehicleCoverage = policyTerms.flatMap((t) =>
      t.vehicles.map((v) => ({ termId: v.termId, vehicleId: v.vehicleId }))
    );
    return {
      ...row,
      terms: policyTerms,
      termVehicleCoverage,
      vehicleIds: [...new Set(termVehicleCoverage.map((tc) => tc.vehicleId))],
      drivers: drivers.get(row.id) ?? [],
    };
  });
  const currencies = new Map(
    of<{ userId: string; currencyUnit: string | null }>('cur').map(({ row }) => [
      row.userId,
      row.currencyUnit,
    ])
  );
  return { policies, currencies };
}

export async function readPolicies(scope: PolicyScope) {
  const rows = await rawAll<Record<string, unknown>>(
    appContext().asyncDb,
    policiesStatement(scope)
  );
  const { policies, currencies } = assemblePolicies(rows);
  const currencyOf = (userId: string) => currencies.get(userId) ?? DEFAULT_CURRENCY;
  return {
    policies,
    currencyOf,
    scaleOf: (userId: string) => minorUnitScale(currencyOf(userId)),
  };
}
