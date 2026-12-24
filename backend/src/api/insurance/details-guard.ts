import { and, type Column, eq, isNotNull, type SQL, sql, type Table } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { carChangedHands, type LockTarget, lockTargets, vehicleRow } from '../../db/row-locks';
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
import { ownsCoveredCars } from './owner-scope';
import type { FullPolicy, FullTerm } from './read';

export interface TermTarget {
  policy: FullPolicy;
  term: FullTerm;
  scale: number;
  currency: string;
}

const CURRENCY_CHANGED = 'The currency changed while this was being saved. Reload and try again';

const rowOf = (table: Table, column: Column, id: string) =>
  sql`select 1 from ${table} where ${eq(column, id)}`;

const passes = (...checks: (SQL | undefined)[]) => and(...checks) as SQL;

function coverageCarIds(input: TermDetailsInput): string[] {
  const ids = (input.coverages ?? []).flatMap((c) => (c.vehicleId ? [c.vehicleId] : []));
  return [...new Set(ids)];
}

export function termDetailLocks(target: TermTarget, input: TermDetailsInput): LockTarget[] {
  const { policy, term } = target;
  const cars = [...new Set([...term.vehicles.map((v) => v.vehicleId), ...coverageCarIds(input)])];
  return [
    { strength: 'key share', rows: rowOf(userPreferences, userPreferences.userId, policy.userId) },
    ...lockTargets('share', cars.sort().map(vehicleRow)),
    { strength: 'key share', rows: rowOf(insurancePolicies, insurancePolicies.id, policy.id) },
    { strength: 'no key update', rows: rowOf(insuranceTerms, insuranceTerms.id, term.id) },
  ];
}

export function policyDetailLocks(policy: FullPolicy): LockTarget[] {
  return [
    { strength: 'no key update', rows: rowOf(insurancePolicies, insurancePolicies.id, policy.id) },
  ];
}

export function policyStillOwned(policy: FullPolicy): SQL {
  const owned = passes(
    eq(insurancePolicies.id, policy.id),
    eq(insurancePolicies.userId, policy.userId)
  );
  return sql`exists (select 1 from ${insurancePolicies} where ${owned})`;
}

function termOnPolicy({ policy, term }: TermTarget): SQL {
  const onPolicy = passes(eq(insuranceTerms.id, term.id), eq(insuranceTerms.policyId, policy.id));
  return passes(
    policyStillOwned(policy),
    sql`exists (select 1 from ${insuranceTerms} where ${onPolicy})`
  );
}

function archivedCarOnTerm(termId: string): SQL {
  const archived = passes(eq(insuranceTermVehicles.termId, termId), isNotNull(vehicles.archivedAt));
  return sql`exists (select 1 from ${insuranceTermVehicles} inner join ${vehicles} on ${eq(vehicles.id, insuranceTermVehicles.vehicleId)} where ${archived})`;
}

function carOnTerm(termId: string, vehicleId: string): SQL {
  const linked = passes(
    eq(insuranceTermVehicles.termId, termId),
    eq(insuranceTermVehicles.vehicleId, vehicleId)
  );
  return sql`exists (select 1 from ${insuranceTermVehicles} where ${linked})`;
}

export function termStillWritable(target: TermTarget, input: TermDetailsInput): SQL {
  const { policy, term } = target;
  return passes(
    ownerCurrencyIs(policy.userId, target.currency),
    termOnPolicy(target),
    ownsCoveredCars(term.id, policy.userId),
    sql`not ${archivedCarOnTerm(term.id)}`,
    ...coverageCarIds(input).map((car) => carOnTerm(term.id, car))
  );
}

const flag = (check: SQL) => sql`case when ${check} then 1 else 0 end`;

export async function refuseTermSave(db: AppHandle, target: TermTarget): Promise<never> {
  const [row] = await rawAll<{ found: unknown; archived: unknown; sameCurrency: unknown }>(
    db,
    sql`select ${flag(termOnPolicy(target))} as "found", ${flag(archivedCarOnTerm(target.term.id))} as "archived", ${flag(ownerCurrencyIs(target.policy.userId, target.currency))} as "sameCurrency"`
  );
  if (Number(row?.found) !== 1) throw new NotFoundError('Insurance term');
  if (Number(row?.archived) === 1) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  if (Number(row?.sameCurrency) !== 1) throw new ConflictError(CURRENCY_CHANGED);
  throw carChangedHands();
}
