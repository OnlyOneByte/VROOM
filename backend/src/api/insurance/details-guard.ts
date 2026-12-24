import {
  and,
  type Column,
  eq,
  isNotNull,
  isNull,
  notInArray,
  type SQL,
  sql,
  type Table,
} from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import {
  carChangedHands,
  type LockTarget,
  lockTargets,
  ownsCars,
  vehicleRow,
} from '../../db/row-locks';
import {
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
  vehicles,
} from '../../db/schema';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { ARCHIVED_CAR_MESSAGE } from '../../utils/vehicle-access';
import { ownerCurrencyIs } from '../settings/repository';
import type { TermDetailsInput } from './details-validation';
import type { FullPolicy, FullTerm } from './read';

export interface TermTarget {
  policy: FullPolicy;
  term: FullTerm;
  scale: number;
  currency: string;
}

const CURRENCY_CHANGED = 'The currency changed while this was being saved. Reload and try again';
const CARS_CHANGED =
  'The cars on this policy changed while this was being saved. Reload and try again';

const rowOf = (table: Table, column: Column, id: string) =>
  sql`select 1 from ${table} where ${eq(column, id)}`;

const passes = (...checks: (SQL | undefined)[]) => and(...checks) as SQL;

const termCars = (term: FullTerm) => term.vehicles.map((v) => v.vehicleId);

function coverageCarIds(input: TermDetailsInput): string[] {
  const ids = (input.coverages ?? []).flatMap((c) => (c.vehicleId ? [c.vehicleId] : []));
  return [...new Set(ids)];
}

const carLocks = (ids: string[]) => lockTargets('share', [...new Set(ids)].sort().map(vehicleRow));

export function termDetailLocks(target: TermTarget, input: TermDetailsInput): LockTarget[] {
  const { policy, term } = target;
  return [
    { strength: 'key share', rows: rowOf(userPreferences, userPreferences.userId, policy.userId) },
    ...carLocks([...termCars(term), ...coverageCarIds(input)]),
    { strength: 'key share', rows: rowOf(insurancePolicies, insurancePolicies.id, policy.id) },
    { strength: 'update', rows: rowOf(insuranceTerms, insuranceTerms.id, term.id) },
  ];
}

export function policyDetailLocks(policy: FullPolicy): LockTarget[] {
  return [
    ...carLocks(policy.vehicleIds),
    { strength: 'no key update', rows: rowOf(insurancePolicies, insurancePolicies.id, policy.id) },
  ];
}

function policyOwned(policy: FullPolicy): SQL {
  const owned = passes(
    eq(insurancePolicies.id, policy.id),
    eq(insurancePolicies.userId, policy.userId)
  );
  return sql`exists (select 1 from ${insurancePolicies} where ${owned})`;
}

function termOnPolicy({ policy, term }: TermTarget): SQL {
  const onPolicy = passes(eq(insuranceTerms.id, term.id), eq(insuranceTerms.policyId, policy.id));
  return passes(
    policyOwned(policy),
    sql`exists (select 1 from ${insuranceTerms} where ${onPolicy})`
  );
}

const termCarRows = (where: SQL) =>
  sql`select 1 from ${insuranceTermVehicles} inner join ${vehicles} on ${eq(vehicles.id, insuranceTermVehicles.vehicleId)} where ${where}`;

const policyCarRows = (policyId: string, where?: SQL) =>
  termCarRows(
    passes(
      sql`${insuranceTermVehicles.termId} in (select ${insuranceTerms.id} from ${insuranceTerms} where ${eq(insuranceTerms.policyId, policyId)})`,
      where
    )
  );

function archivedCarOnTerm(termId: string): SQL {
  const archived = passes(eq(insuranceTermVehicles.termId, termId), isNotNull(vehicles.archivedAt));
  return sql`exists (${termCarRows(archived)})`;
}

function carOnTerm(termId: string, vehicleId: string): SQL {
  const linked = passes(
    eq(insuranceTermVehicles.termId, termId),
    eq(insuranceTermVehicles.vehicleId, vehicleId)
  );
  return sql`exists (select 1 from ${insuranceTermVehicles} where ${linked})`;
}

const outside = (ids: string[]) =>
  ids.length > 0 ? notInArray(insuranceTermVehicles.vehicleId, ids) : undefined;

function termCarsAre(term: FullTerm): SQL {
  const ids = termCars(term);
  const members = sql`select 1 from ${insuranceTermVehicles} where ${eq(insuranceTermVehicles.termId, term.id)}`;
  const others = passes(eq(insuranceTermVehicles.termId, term.id), outside(ids));
  return passes(
    sql`(select count(*) from (${members}) as members) = ${ids.length}`,
    sql`not exists (select 1 from ${insuranceTermVehicles} where ${others})`
  );
}

function policyCarsWithin(policy: FullPolicy): SQL {
  const others = policyCarRows(policy.id, outside(policy.vehicleIds));
  return sql`not exists (${others})`;
}

function policyCarsAllArchived(policyId: string): SQL {
  return passes(
    sql`exists (${policyCarRows(policyId)})`,
    sql`not exists (${policyCarRows(policyId, isNull(vehicles.archivedAt))})`
  );
}

export function termStillWritable(target: TermTarget, input: TermDetailsInput): SQL {
  const { policy, term } = target;
  return passes(
    ownerCurrencyIs(policy.userId, target.currency),
    termOnPolicy(target),
    termCarsAre(term),
    ownsCars(termCars(term), policy.userId),
    sql`not ${archivedCarOnTerm(term.id)}`,
    ...coverageCarIds(input).map((car) => carOnTerm(term.id, car))
  );
}

export function policyStillWritable(policy: FullPolicy): SQL {
  return passes(
    policyOwned(policy),
    policyCarsWithin(policy),
    sql`not (${policyCarsAllArchived(policy.id)})`
  );
}

const flag = (check: SQL) => sql`case when ${check} then 1 else 0 end`;

type Flags = Record<string, unknown>;

async function flags(db: AppHandle, checks: Record<string, SQL>): Promise<Flags> {
  const cells = Object.entries(checks).map(
    ([name, check]) => sql`${flag(check)} as ${sql.identifier(name)}`
  );
  const [row] = await rawAll<Flags>(db, sql`select ${sql.join(cells, sql`, `)}`);
  return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, Number(v) === 1]));
}

export async function refuseTermSave(db: AppHandle, target: TermTarget): Promise<never> {
  const row = await flags(db, {
    found: termOnPolicy(target),
    sameCars: termCarsAre(target.term),
    archived: archivedCarOnTerm(target.term.id),
    sameCurrency: ownerCurrencyIs(target.policy.userId, target.currency),
  });
  if (!row.found) throw new NotFoundError('Insurance term');
  if (!row.sameCars) throw new ConflictError(CARS_CHANGED);
  if (row.archived) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  if (!row.sameCurrency) throw new ConflictError(CURRENCY_CHANGED);
  throw carChangedHands();
}

export async function refusePolicySave(db: AppHandle, policy: FullPolicy): Promise<never> {
  const row = await flags(db, {
    found: policyOwned(policy),
    sameCars: policyCarsWithin(policy),
  });
  if (!row.found) throw new NotFoundError('Insurance policy');
  if (!row.sameCars) throw new ConflictError(CARS_CHANGED);
  throw new ValidationError(ARCHIVED_CAR_MESSAGE);
}
