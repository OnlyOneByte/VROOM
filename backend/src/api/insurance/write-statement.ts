import { type Column, getTableColumns, inArray, is, SQL, sql, type Table } from 'drizzle-orm';
import { insertSelectFields, typed } from '../../db/dialect';
import {
  type LockTarget,
  lockTargets,
  ownerCurrency,
  ownsCar,
  ownsCars,
  vehicleRow,
} from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  type NewExpense,
  type PhotoRef,
  photoRefs,
  photos,
  releasedColumns,
  type UserProvider,
  userPreferences,
  userProviders,
  users,
  vehicles,
} from '../../db/schema';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { policyCarsWithin, termCarsWithin } from './policy-locks';
import {
  decodeItems,
  type Item,
  type Kind,
  type Layout,
  NO_ORDER,
  POLICY_LAYOUT,
  policyFingerprint,
  selectList,
  TERM_ORDER,
} from './read';

export type Values = Record<string, unknown>;

export const WRITE_STAMP = sql`(select at from stamp)`;

export interface StampAfter {
  policyId: string;
  termId?: string;
}

function stampStatement({ policyId, termId }: StampAfter): SQL {
  const previous = [
    sql`(select ${insurancePolicies.updatedAt} from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId})`,
  ];
  if (termId) {
    previous.push(
      sql`(select ${insuranceTerms.updatedAt} from ${insuranceTerms} where ${insuranceTerms.id} = ${termId})`
    );
  }
  return sql`select greatest(cast(floor(extract(epoch from clock_timestamp())) as bigint), ${sql.join(previous, sql`, `)}) as at`;
}

export interface KeyedSet {
  key: Values;
  set: Values;
}

export interface TermVehicleRow {
  termId: string;
  vehicleId: string;
  premiumAmount: number | null;
  ordinal: number;
}

export interface PolicyChanges {
  policyInsert?: Values;
  policyUpdate?: KeyedSet;
  termInserts: Values[];
  termUpdates: KeyedSet[];
  termDeletes: string[];
  tvInserts: TermVehicleRow[];
  tvResets: TermVehicleRow[];
  tvUpdates: KeyedSet[];
  tvDeletes: Values[];
  replacedTermRows: string[];
  covInserts: Values[];
  covUpdates: KeyedSet[];
  covDeletes: string[];
  expenseTerms: string[];
  expenseInserts: NewExpense[];
  stampAfter?: StampAfter;
}

export function noChanges(): PolicyChanges {
  return {
    termInserts: [],
    termUpdates: [],
    termDeletes: [],
    tvInserts: [],
    tvResets: [],
    tvUpdates: [],
    tvDeletes: [],
    replacedTermRows: [],
    covInserts: [],
    covUpdates: [],
    covDeletes: [],
    expenseTerms: [],
    expenseInserts: [],
  };
}

export interface WriteGuard {
  userId: string;
  policyId?: string;
  fingerprint?: string;
  currency?: string;
  activeCars: string[];
  unarchivedCoverOf?: string;
  coverWithin?: CoverWithin;
}

export interface CoverWithin {
  termId: string;
  cars: string[];
}

export interface WriteResult {
  ok: boolean;
  items: Item[];
  refs: PhotoRef[];
  providers: UserProvider[];
}

const WRITE_LAYOUT: Layout = [...POLICY_LAYOUT, 'ref', 'prov', 'ok'];
const GUARDED = sql`exists (select 1 from guard)`;

export const list = (kind: Kind, order: SQL = NO_ORDER) => selectList(kind, order, WRITE_LAYOUT);

function columnOf(table: Table, key: string): Column {
  const column = getTableColumns(table)[key];
  if (!column) throw new Error(`Unknown column ${key}`);
  return column;
}

function paramOf(table: Table, key: string, value: unknown): SQL {
  const column = columnOf(table, key);
  if (is(value, SQL)) return value;
  return typed(sql`${sql.param(value, column)}`, column);
}

function matches(table: Table, key: Values): SQL {
  return sql.join(
    Object.entries(key).map(
      ([name, value]) => sql`${columnOf(table, name)} = ${paramOf(table, name, value)}`
    ),
    sql` and `
  );
}

export function assignments(table: Table, set: Values): SQL {
  return sql.join(
    Object.entries(set).map(
      ([name, value]) =>
        sql`${sql.identifier(columnOf(table, name).name)} = ${paramOf(table, name, value)}`
    ),
    sql`, `
  );
}

function columnNames(table: Table): SQL {
  return sql.join(
    Object.values(releasedColumns(table)).map((column) => sql.identifier(column.name)),
    sql`, `
  );
}

function insertRows(table: Table, rows: Record<string, SQL>[], returning: SQL): SQL {
  const selects = rows.map(
    (fields) => sql`select ${sql.join(Object.values(fields), sql`, `)} from guard`
  );
  return sql`insert into ${table} (${columnNames(table)}) ${sql.join(selects, sql` union all `)} returning ${returning}`;
}

function guardStatement(guard: WriteGuard): SQL {
  const conditions: SQL[] = [sql`${users.id} = ${guard.userId}`];
  if (guard.policyId) {
    conditions.push(
      sql`exists (select 1 from ${insurancePolicies} where ${insurancePolicies.id} = ${guard.policyId} and ${insurancePolicies.userId} = ${guard.userId})`
    );
  }
  if (guard.fingerprint && guard.policyId) {
    conditions.push(sql`${policyFingerprint(guard.policyId)} = ${guard.fingerprint}`);
  }
  if (guard.currency) {
    conditions.push(sql`${ownerCurrency(guard.userId, DEFAULT_CURRENCY)} = ${guard.currency}`);
  }
  const cars = [...new Set(guard.activeCars)];
  const owned = ownsCars(cars, guard.userId);
  if (owned) {
    conditions.push(owned, sql`${users.disabledAt} is null`);
    conditions.push(
      sql`not exists (select 1 from ${vehicles} where ${vehicles.id} in (${sql.join(
        cars.map((car) => sql`${car}`),
        sql`, `
      )}) and ${vehicles.archivedAt} is not null)`
    );
  }
  if (guard.unarchivedCoverOf) {
    conditions.push(
      sql`not exists (select 1 from ${insuranceTermVehicles} inner join ${vehicles} on ${vehicles.id} = ${insuranceTermVehicles.vehicleId} where ${insuranceTermVehicles.termId} = ${guard.unarchivedCoverOf} and ${vehicles.archivedAt} is not null)`
    );
  }
  if (guard.coverWithin) {
    conditions.push(termCarsWithin(guard.coverWithin.termId, guard.coverWithin.cars));
  }
  return sql`select 1 as ok from ${users} where ${sql.join(conditions, sql` and `)}`;
}

function idList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `
  );
}

type Cte = [string, SQL, number?];

export const WRITE_CONFLICT = 'insurance write conflict';

function policyCtes(changes: PolicyChanges): Cte[] {
  const ctes: Cte[] = [];
  if (changes.policyInsert) {
    ctes.push([
      'pol_ins',
      insertRows(
        insurancePolicies,
        [insertSelectFields(insurancePolicies, changes.policyInsert)],
        list('pol')
      ),
      1,
    ]);
  }
  if (changes.policyUpdate) {
    const { key, set } = changes.policyUpdate;
    ctes.push([
      'pol_upd',
      sql`update ${insurancePolicies} set ${assignments(insurancePolicies, set)} where ${matches(insurancePolicies, key)} and ${GUARDED} returning ${list('pol')}`,
      1,
    ]);
  }
  return ctes;
}

function updateCtes(
  prefix: string,
  table: Table,
  kind: Kind,
  updates: KeyedSet[],
  extra: SQL = sql``
): Cte[] {
  const order = kind === 'term' ? TERM_ORDER : NO_ORDER;
  return updates.map(({ key, set }, i) => [
    `${prefix}_upd_${i}`,
    sql`update ${table} set ${assignments(table, set)} where ${matches(table, key)}${extra} and ${GUARDED} returning ${list(kind, order)}`,
    1,
  ]);
}

const LEGACY_ONLY = sql` and ${insuranceCoverages.fromBefore} = ${paramOf(insuranceCoverages, 'fromBefore', true)}`;

function termCtes(changes: PolicyChanges): Cte[] {
  const ctes: Cte[] = [];
  if (changes.termInserts.length > 0) {
    ctes.push([
      'term_ins',
      insertRows(
        insuranceTerms,
        changes.termInserts.map((row) => insertSelectFields(insuranceTerms, row)),
        list('term', TERM_ORDER)
      ),
      changes.termInserts.length,
    ]);
  }
  ctes.push(...updateCtes('term', insuranceTerms, 'term', changes.termUpdates));
  if (changes.termDeletes.length > 0) {
    ctes.push([
      'term_del',
      sql`delete from ${insuranceTerms} where ${insuranceTerms.id} in (${idList(changes.termDeletes)}) and ${GUARDED} returning ${insuranceTerms.id}`,
      changes.termDeletes.length,
    ]);
  }
  return ctes;
}

function positionBase(replaced: readonly string[]): SQL {
  const others =
    replaced.length > 0
      ? sql` where ${insuranceTermVehicles.termId} not in (${idList(replaced)})`
      : sql``;
  return sql`(select coalesce(max(${insuranceTermVehicles.position}), 0) from ${insuranceTermVehicles}${others})`;
}

function termVehicleCtes(changes: PolicyChanges): Cte[] {
  const ctes: Cte[] = [];
  const base = positionBase(changes.replacedTermRows);
  const position = (ordinal: number) => sql`${base} + ${ordinal}`;
  if (changes.tvInserts.length > 0) {
    const rows = changes.tvInserts.map((row) => ({
      ...insertSelectFields(insuranceTermVehicles, {
        termId: row.termId,
        vehicleId: row.vehicleId,
        premiumAmount: row.premiumAmount,
      }),
      position: position(row.ordinal),
    }));
    ctes.push(['tv_ins', insertRows(insuranceTermVehicles, rows, list('tv')), rows.length]);
  }
  changes.tvResets.forEach((row, i) => {
    const key = matches(insuranceTermVehicles, { termId: row.termId, vehicleId: row.vehicleId });
    const reset = assignments(insuranceTermVehicles, {
      premiumAmount: row.premiumAmount,
      addedOn: null,
      removedOn: null,
      lienholder: null,
    });
    ctes.push([
      `tv_reset_${i}`,
      sql`update ${insuranceTermVehicles} set ${reset}, ${sql.identifier(insuranceTermVehicles.position.name)} = ${position(row.ordinal)} where ${key} and ${GUARDED} returning ${list('tv')}`,
      1,
    ]);
  });
  ctes.push(...updateCtes('tv', insuranceTermVehicles, 'tv', changes.tvUpdates));
  changes.tvDeletes.forEach((key, i) => {
    ctes.push([
      `tv_del_${i}`,
      sql`delete from ${insuranceTermVehicles} where ${matches(insuranceTermVehicles, key)} and ${GUARDED} returning 1`,
      1,
    ]);
  });
  return ctes;
}

function coverageCtes(changes: PolicyChanges): Cte[] {
  const ctes: Cte[] = [];
  if (changes.covInserts.length > 0) {
    ctes.push([
      'cov_ins',
      insertRows(
        insuranceCoverages,
        changes.covInserts.map((row) => insertSelectFields(insuranceCoverages, row)),
        list('cov')
      ),
      changes.covInserts.length,
    ]);
  }
  ctes.push(...updateCtes('cov', insuranceCoverages, 'cov', changes.covUpdates, LEGACY_ONLY));
  if (changes.covDeletes.length > 0) {
    ctes.push([
      'cov_del',
      sql`delete from ${insuranceCoverages} where ${insuranceCoverages.id} in (${idList(changes.covDeletes)})${LEGACY_ONLY} and ${GUARDED} returning 1`,
      changes.covDeletes.length,
    ]);
  }
  return ctes;
}

function expenseCtes(changes: PolicyChanges, userId: string): Cte[] {
  const ctes: Cte[] = [];
  if (changes.expenseTerms.length > 0) {
    ctes.push([
      'exp_gone',
      sql`delete from ${expenses} where ${expenses.sourceType} = 'insurance_term' and ${expenses.sourceId} in (${idList(changes.expenseTerms)}) and ${expenses.userId} = ${userId} and ${GUARDED} returning ${expenses.id} as id`,
    ]);
    ctes.push([
      'photo_gone',
      sql`delete from ${photos} where ${photos.entityType} = 'expense' and ${photos.entityId} in (select id from exp_gone) returning ${photos.id} as id`,
    ]);
  }
  if (changes.expenseInserts.length > 0) {
    ctes.push([
      'exp_ins',
      insertRows(
        expenses,
        changes.expenseInserts.map((row) => insertSelectFields(expenses, row)),
        list('prem')
      ),
      changes.expenseInserts.length,
    ]);
  }
  return ctes;
}

const RETURNING_PREFIXES = ['pol_', 'term_ins', 'term_upd', 'tv_ins', 'tv_reset', 'tv_upd'];
const RETURNING_MORE = ['cov_ins', 'cov_upd', 'exp_ins'];

function returnsRows(name: string): boolean {
  return [...RETURNING_PREFIXES, ...RETURNING_MORE].some((prefix) => name.startsWith(prefix));
}

export function photosGone(ownerId: string, photoIds: SQL): SQL[] {
  return [
    sql`select ${list('ref')} from ${photoRefs} where ${photoRefs.photoId} in (${photoIds})`,
    sql`select ${list('prov')} from ${userProviders} where ${userProviders.userId} = ${ownerId} and ${userProviders.id} in (select ${photoRefs.providerId} from ${photoRefs} where ${photoRefs.photoId} in (${photoIds}))`,
  ];
}

function countOf(name: string): SQL {
  return sql`(select count(*) from ${sql.raw(name)})`;
}

export function allApplied(checks: readonly [string, number][], guarded = sql`guard`): SQL {
  if (checks.length === 0) return sql`true`;
  const expected = checks.map(([name, rows]) => sql`${countOf(name)} = ${rows}`);
  const seen = sql.join(
    checks.map(([name]) => sql`cast(${countOf(name)} as text)`),
    sql` || ',' || `
  );
  return sql`case when not exists (select 1 from ${guarded}) or (${sql.join(expected, sql` and `)}) then true else cast(cast(${WRITE_CONFLICT} as text) || ': ' || ${seen} as boolean) end`;
}

export function writeStatement(changes: PolicyChanges, guard: WriteGuard): SQL {
  const ctes: Cte[] = [
    ['guard', guardStatement(guard)],
    ...(changes.stampAfter ? [['stamp', stampStatement(changes.stampAfter)] as Cte] : []),
    ...policyCtes(changes),
    ...termCtes(changes),
    ...termVehicleCtes(changes),
    ...coverageCtes(changes),
    ...expenseCtes(changes, guard.userId),
  ];
  const checks = ctes.flatMap(([name, , rows]): [string, number][] =>
    rows === undefined ? [] : [[name, rows]]
  );
  const outputs = [
    sql`select ${list('ok')} from guard where ${allApplied(checks)}`,
    ...ctes
      .filter(([name]) => returnsRows(name))
      .map(([name]) => sql`select * from ${sql.raw(name)}`),
    ...(changes.expenseTerms.length > 0
      ? photosGone(guard.userId, sql`select id from photo_gone`)
      : []),
  ];
  const withs = sql.join(
    ctes.map(([name, body]) => sql`${sql.raw(name)} as (${body})`),
    sql`, `
  );
  return sql`with ${withs} ${sql.join(outputs, sql` union all `)}`;
}

export function decodeWrite(rows: Record<string, unknown>[]): WriteResult {
  const items = decodeItems(rows, WRITE_LAYOUT);
  return {
    ok: items.some((item) => item.kind === 'ok'),
    items: items.filter((item) => !['ok', 'ref', 'prov'].includes(item.kind)),
    refs: items.filter((item) => item.kind === 'ref').map((item) => item.row as PhotoRef),
    providers: items.filter((item) => item.kind === 'prov').map((item) => item.row as UserProvider),
  };
}

export interface RemovedFiles {
  refs: PhotoRef[];
  providers: UserProvider[];
}

export function photosDeleteStatement(ctes: SQL, userId: string): SQL {
  return sql`with ${ctes} select ${list('ok')} from gone union all ${sql.join(photosGone(userId, sql`select id from photo_gone`), sql` union all `)}`;
}

export function usableCar(vehicleId: string, userId: string): SQL {
  return sql`${ownsCar(vehicleId, userId)} and exists (select 1 from ${vehicles} inner join ${users} on ${users.id} = ${vehicles.userId} where ${vehicles.id} = ${vehicleId} and ${vehicles.archivedAt} is null and ${users.disabledAt} is null)`;
}

export function ownPolicy(policyId: string, userId: string): SQL {
  return sql`select ${insurancePolicies.id} as id from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId} and ${insurancePolicies.userId} = ${userId}`;
}

export function policyLock(policyId: string): LockTarget {
  return {
    strength: 'update',
    rows: sql`select 1 from ${insurancePolicies} where ${insurancePolicies.id} = ${policyId}`,
  };
}

export function policyTermsLock(policyId: string, termIds?: readonly string[]): LockTarget {
  const onPolicy = sql`${insuranceTerms.policyId} = ${policyId}`;
  const only = termIds ? sql` and ${inArray(insuranceTerms.id, [...termIds])}` : sql``;
  return {
    strength: 'update',
    rows: sql`select 1 from ${insuranceTerms} where ${onPolicy}${only}`,
  };
}

export function preferencesLock(ownerId: string): LockTarget {
  return {
    strength: 'key share',
    rows: sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${ownerId}`,
  };
}

export function policyWriteLocks(
  ownerId: string,
  policyId: string | undefined,
  cars: readonly string[] = [],
  terms?: readonly string[]
): LockTarget[] {
  const ownedCar = (car: string) => sql`${vehicleRow(car)} and ${vehicles.userId} = ${ownerId}`;
  const carLocks = lockTargets('share', [...new Set(cars)].sort().map(ownedCar));
  const policyLocks = policyId ? [policyLock(policyId), policyTermsLock(policyId, terms)] : [];
  return [preferencesLock(ownerId), ...carLocks, ...policyLocks];
}

export function policyDeleteStatement(policyId: string, userId: string, cars: string[]): SQL {
  const ctes = sql`own as (${ownPolicy(policyId, userId)} and ${policyCarsWithin(policyId, cars)}),
    terms as (select ${insuranceTerms.id} as id from ${insuranceTerms} where ${insuranceTerms.policyId} in (select id from own)),
    claims as (select ${insuranceClaims.id} as id from ${insuranceClaims} where ${insuranceClaims.policyId} in (select id from own)),
    exp_gone as (delete from ${expenses} where ${expenses.sourceType} = 'insurance_term' and ${expenses.sourceId} in (select id from terms) and ${expenses.userId} = ${userId} returning ${expenses.id} as id),
    owners as (select 'insurance_policy' as kind, id from own union all select 'insurance_claim', id from claims union all select 'expense', id from exp_gone),
    photo_gone as (delete from ${photos} where (${photos.entityType}, ${photos.entityId}) in (select kind, id from owners) returning ${photos.id} as id),
    gone as (delete from ${insurancePolicies} where ${insurancePolicies.id} in (select id from own) returning ${insurancePolicies.id})`;
  return photosDeleteStatement(ctes, userId);
}
