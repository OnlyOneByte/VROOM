import { type Column, getTableName, type SQL, sql, type Table } from 'drizzle-orm';
import { insertionOrder, typed } from '../../db/dialect';
import type { InsuranceClaim, InsurancePolicy, InsuranceTerm } from '../../db/schema';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  photoRefs,
  releasedColumns,
  userPreferences,
  userProviders,
} from '../../db/schema';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { TermCoverageRow } from './policy-types';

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
  | { vehicleId: string }
  | { vehicleId: string; userId: string };

type Cells = [string, Column][];
const tableCells = (table: Table): Cells => Object.entries(releasedColumns(table));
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
  clm: tableCells(insuranceClaims),
  ref: tableCells(photoRefs),
  prov: tableCells(userProviders),
  ok: [],
} satisfies Record<string, Cells>;
export type Kind = keyof typeof BLOCKS;
export type Layout = readonly Kind[];
export const POLICY_LAYOUT: Layout = ['pol', 'term', 'tv', 'cov', 'drv', 'disc', 'prem', 'cur'];
export const CLAIMS_LAYOUT: Layout = [...POLICY_LAYOUT, 'clm'];

export interface Item {
  kind: Kind;
  row: Record<string, unknown>;
  order: unknown;
}

const typedNull = (column: Column): SQL => typed(sql.raw('null'), column);

export const NO_ORDER = typedNull(insuranceTerms.id);
export const TERM_ORDER = insertionOrder(insuranceTerms, insuranceTerms.id);

export function selectList(kind: Kind, order: SQL, layout: Layout = POLICY_LAYOUT): SQL {
  let index = 0;
  const cells = layout.flatMap((block) =>
    BLOCKS[block].map(([, column]) => {
      const cell = block === kind ? sql`${column}` : typedNull(column);
      return sql`${cell} as ${sql.raw(`c${index++}`)}`;
    })
  );
  return sql.join([sql.raw(`'${kind}' as k`), sql`${order} as o`, ...cells], sql`, `);
}

function decode(kind: Kind, row: Record<string, unknown>, layout: Layout): Record<string, unknown> {
  let offset = 0;
  for (const block of layout) {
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

export function decodeItems(rows: Record<string, unknown>[], layout: Layout): Item[] {
  return rows.map((row) => {
    const kind = row.k as Kind;
    return { kind, row: decode(kind, row, layout), order: row.o };
  });
}

function policyIdsIn(scope: PolicyScope): SQL {
  if ('vehicleId' in scope && 'userId' in scope) {
    return sql`select ${insuranceTerms.policyId} from ${insuranceTerms} inner join ${insuranceTermVehicles} on ${insuranceTermVehicles.termId} = ${insuranceTerms.id} inner join ${insurancePolicies} on ${insurancePolicies.id} = ${insuranceTerms.policyId} where ${insuranceTermVehicles.vehicleId} = ${scope.vehicleId} and ${insurancePolicies.userId} = ${scope.userId}`;
  }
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

export function writtenRows(kind: WrittenKind, written: string): SQL {
  const table = sql.identifier(getTableName(WRITTEN_TABLES[kind]));
  const order = kind === 'term' ? TERM_ORDER : NO_ORDER;
  return sql`select ${selectList(kind, order)} from ${sql.identifier(written)} as ${table}`;
}

export interface ClaimsScope {
  claimId?: string;
}

function claimsPart(policyIds: SQL, layout: Layout, claims: ClaimsScope): SQL {
  const one = claims.claimId ? sql` and ${insuranceClaims.id} = ${claims.claimId}` : sql``;
  return sql`select ${selectList('clm', NO_ORDER, layout)} from ${insuranceClaims} where ${insuranceClaims.policyId} in (${policyIds})${one}`;
}

export function policiesStatement(
  scope: PolicyScope,
  layout: Layout = POLICY_LAYOUT,
  claims?: ClaimsScope,
  replaced: Replaced = {}
): SQL {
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
  const none = NO_ORDER;
  const list = (kind: Kind, order: SQL = none) => selectList(kind, order, layout);
  const parts = [
    sql`select ${list('pol')} from ${insurancePolicies} where ${kept('pol', sql`${insurancePolicies.id} in (${policyIds})`)}`,
    sql`select ${list('term', TERM_ORDER)} from ${insuranceTerms} where ${kept('term', sql`${insuranceTerms.policyId} in (${policyIds})`)}`,
    sql`select ${list('tv')} from ${insuranceTermVehicles} where ${insuranceTermVehicles.termId} in (${termIds})`,
    sql`select ${list('cov')} from ${insuranceCoverages} where ${kept('cov', sql`${insuranceCoverages.termId} in (${termIds})`)}`,
    sql`select ${list('drv')} from ${insurancePolicyDrivers} where ${kept('drv', sql`${insurancePolicyDrivers.policyId} in (${policyIds})`)}`,
    sql`select ${list('disc')} from ${insuranceTermDiscounts} where ${kept('disc', sql`${insuranceTermDiscounts.termId} in (${termIds})`)}`,
    sql`select ${list('prem')} from ${expenses} inner join ${insuranceTerms} on ${insuranceTerms.id} = ${expenses.sourceId} inner join ${insurancePolicies} on ${insurancePolicies.id} = ${insuranceTerms.policyId} where ${expenses.sourceType} = 'insurance_term' and ${expenses.userId} = ${insurancePolicies.userId} and ${insuranceTerms.id} in (${termIds})`,
    sql`select ${list('cur')} from ${userPreferences} where ${userPreferences.userId} in (${owners})`,
    ...(claims ? [claimsPart(policyIds, layout, claims)] : []),
  ];
  return sql.join(parts, sql` union all `);
}

export function policyFingerprint(policyId: string): SQL {
  const owner = sql`select ${insurancePolicies.userId} from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId}`;
  const currency = sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} in (${owner})), ${DEFAULT_CURRENCY})`;
  return sql`(select md5(string_agg(snap::text, '|' order by snap::text) || '|' || ${currency}) from (${policiesStatement({ policyId })}) as snap where snap.k <> 'cur')`;
}

const byNumber = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));

function newestFirst(a: { term: InsuranceTerm; order: unknown }, b: typeof a): number {
  return b.term.endDate.getTime() - a.term.endDate.getTime() || byNumber(b.order, a.order);
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
}

function rowsOf<T>(items: readonly Item[], kind: Kind): { row: T; order: unknown }[] {
  return items
    .filter((item) => item.kind === kind)
    .map((item) => ({ row: item.row as T, order: item.order }));
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);

function termParts(items: readonly Item[]) {
  const of = <T>(kind: Kind) => rowsOf<T>(items, kind).map((x) => x.row);
  return {
    vehicles: groupBy(
      of<InsuranceTermVehicle>('tv').sort((a, b) => a.position - b.position),
      (v) => v.termId
    ),
    coverages: groupBy(of<InsuranceCoverage>('cov').sort(byId), (c) => c.termId),
    discounts: groupBy(of<InsuranceTermDiscount>('disc').sort(byId), (d) => d.termId),
    premiums: groupBy(
      of<PremiumRow>('prem').sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
      (p) => String(p.sourceId)
    ),
  };
}

export function assembleItems(items: readonly Item[]) {
  const parts = termParts(items);
  const drivers = groupBy(
    rowsOf<InsurancePolicyDriver>(items, 'drv')
      .map((x) => x.row)
      .sort((a, b) => a.position - b.position),
    (d) => d.policyId
  );
  const terms = groupBy(
    rowsOf<InsuranceTerm>(items, 'term')
      .map(({ row, order }) => ({ term: row, order }))
      .sort(newestFirst)
      .map(({ term }) => ({
        ...term,
        vehicles: parts.vehicles.get(term.id) ?? [],
        coverages: parts.coverages.get(term.id) ?? [],
        discounts: parts.discounts.get(term.id) ?? [],
        premiumRows: parts.premiums.get(term.id) ?? [],
      })),
    (t) => t.policyId
  );
  const policies: FullPolicy[] = rowsOf<InsurancePolicy>(items, 'pol').map(({ row }) => {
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
    rowsOf<{ userId: string; currencyUnit: string | null }>(items, 'cur').map(({ row }) => [
      row.userId,
      row.currencyUnit,
    ])
  );
  return { policies, currencies };
}

function newestClaimFirst(a: InsuranceClaim, b: InsuranceClaim): number {
  return (
    b.claimDate.getTime() - a.claimDate.getTime() ||
    (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

export function claimsOf(items: readonly Item[]): InsuranceClaim[] {
  return rowsOf<InsuranceClaim>(items, 'clm')
    .map((x) => x.row)
    .sort(newestClaimFirst);
}
