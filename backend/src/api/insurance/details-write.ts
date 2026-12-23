import { createId } from '@paralleldrive/cuid2';
import {
  and,
  type Column,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  notInArray,
  type SQL,
  sql,
} from 'drizzle-orm';
import { insertSelectFields, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import { lockTargets, ownerCurrency, writeUnderLocks } from '../../db/row-locks';
import {
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
} from '../../db/schema';
import { ValidationError } from '../../errors';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { DriverInput, PolicyDetailsInput } from './details-validation';
import type { InsuranceCoverage, InsurancePolicyDriver, InsuranceTermDiscount } from './read';

type Table =
  | typeof insuranceCoverages
  | typeof insuranceTermDiscounts
  | typeof insurancePolicyDrivers;

export interface TermDetailsRows {
  coverages?: InsuranceCoverage[];
  discounts?: InsuranceTermDiscount[];
}

export interface TermTarget {
  policyId: string;
  termId: string;
  userId: string;
  currency: string | null;
}

export interface PolicyDetailsWrite {
  contacts: Partial<Pick<PolicyDetailsInput, 'claimsPhone' | 'roadsidePhone' | 'portalUrl'>>;
  drivers?: InsurancePolicyDriver[];
}

export function savedAt(): Date {
  return new Date(Math.floor(Date.now() / 1000) * 1000);
}

const orderedIds = () => {
  const base = createId();
  return (position: number) => `${base}${position.toString(36).padStart(4, '0')}`;
};

export function coverageRows(
  termId: string,
  coverages: Omit<InsuranceCoverage, 'id' | 'termId' | 'fromBefore' | 'createdAt' | 'updatedAt'>[],
  now: Date
): InsuranceCoverage[] {
  const idAt = orderedIds();
  return coverages.map((coverage, position) => ({
    ...coverage,
    id: idAt(position),
    termId,
    fromBefore: false,
    createdAt: now,
    updatedAt: now,
  }));
}

export function discountRows(
  termId: string,
  discounts: { label: string; amount: number | null }[],
  now: Date
): InsuranceTermDiscount[] {
  const idAt = orderedIds();
  return discounts.map((discount, position) => ({
    id: idAt(position),
    termId,
    label: discount.label,
    amount: discount.amount,
    createdAt: now,
    updatedAt: now,
  }));
}

export function driverRows(
  policyId: string,
  drivers: DriverInput[],
  now: Date
): InsurancePolicyDriver[] {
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

function insertRowsWhere(table: Table, rows: Record<string, unknown>[], gate: SQL): SQL {
  const columns = Object.values(getTableColumns(table)).map((column) =>
    sql.identifier(column.name)
  );
  const selects = rows.map(
    (row) =>
      sql`select ${sql.join(Object.values(insertSelectFields(table, row)), sql`, `)} where ${gate}`
  );
  return sql`insert into ${table} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)}`;
}

function termStillFits(target: TermTarget, rows: TermDetailsRows): SQL {
  const cars = [
    ...new Set((rows.coverages ?? []).flatMap((c) => (c.vehicleId ? [c.vehicleId] : []))),
  ];
  const owned = sql`exists (select 1 from ${insuranceTerms} inner join ${insurancePolicies} on ${insurancePolicies.id} = ${insuranceTerms.policyId} where ${and(eq(insuranceTerms.id, target.termId), eq(insuranceTerms.policyId, target.policyId), eq(insurancePolicies.userId, target.userId))})`;
  const onTerm =
    cars.length === 0
      ? sql`1 = 1`
      : sql`(select count(*) from ${insuranceTermVehicles} where ${and(eq(insuranceTermVehicles.termId, target.termId), inArray(insuranceTermVehicles.vehicleId, cars))}) = ${cars.length}`;
  const sameCurrency = target.currency
    ? sql` and ${ownerCurrency(target.userId, DEFAULT_CURRENCY)} = ${target.currency}`
    : sql``;
  return sql`${owned} and ${onTerm}${sameCurrency}`;
}

interface Step {
  name: string;
  run: (gate: SQL, after: SQL) => SQL;
}

function termSteps(target: TermTarget, rows: TermDetailsRows, now: Date): Step[] {
  const steps: Step[] = [];
  const replace = (
    name: string,
    table: Table,
    termColumn: SQL,
    list: Record<string, unknown>[]
  ) => {
    steps.push({
      name: `cleared_${name}`,
      run: (gate) => sql`delete from ${table} where ${termColumn} = ${target.termId} and ${gate}`,
    });
    if (list.length > 0) {
      steps.push({
        name: `saved_${name}`,
        run: (gate, after) => insertRowsWhere(table, list, sql`${gate} and ${after}`),
      });
    }
  };
  if (rows.coverages) {
    replace('coverages', insuranceCoverages, sql`${insuranceCoverages.termId}`, rows.coverages);
  }
  if (rows.discounts) {
    replace(
      'discounts',
      insuranceTermDiscounts,
      sql`${insuranceTermDiscounts.termId}`,
      rows.discounts
    );
  }
  const legacy = rows.coverages ? { deductibleAmount: null, coverageLimit: null } : {};
  steps.push({
    name: 'touched_term',
    run: (gate) =>
      sql`update ${insuranceTerms} set ${updateSet(insuranceTerms, { ...legacy, updatedAt: now })} where ${eq(insuranceTerms.id, target.termId)} and ${gate}`,
  });
  return steps;
}

function updateSet(table: typeof insuranceTerms | typeof insurancePolicies, values: object): SQL {
  const columns: Record<string, Column> = getTableColumns(table);
  return sql.join(
    Object.entries(values).map(([key, value]) => {
      const column = columns[key];
      if (!column) throw new Error(`Unknown column ${key}`);
      return sql`${sql.identifier(column.name)} = ${value === null ? sql`null` : sql.param(value, column)}`;
    }),
    sql`, `
  );
}

async function runSteps(db: AppDb, lock: SQL, check: SQL, steps: Step[]): Promise<boolean> {
  if (dbCapabilities().oneStatement) {
    const gate = sql`exists (select 1 from checked)`;
    const ctes = steps.map((step, i) => {
      const prior = steps[i - 1];
      const after = prior
        ? sql`(select count(*) from ${sql.identifier(prior.name)}) >= 0`
        : sql`1 = 1`;
      return sql`${sql.identifier(step.name)} as (${step.run(gate, after)} returning 1)`;
    });
    const [row] = await writeUnderLocks<{ ok: unknown }>(
      db,
      lockTargets('no key update', [lock]),
      sql`with checked as (select 1 as one where ${check}), ${sql.join(ctes, sql`, `)} select (select count(*) from checked) as ok`
    );
    return Number(row?.ok ?? 0) > 0;
  }
  return db.transaction(async (tx: AppHandle) => {
    const [row] = await rawAll<{ ok: unknown }>(
      tx,
      sql`select case when ${check} then 1 else 0 end as ok`
    );
    if (Number(row?.ok ?? 0) === 0) return false;
    for (const step of steps)
      await rawAll(tx, sql`${step.run(sql`1 = 1`, sql`1 = 1`)} returning 1`);
    return true;
  });
}

export function saveTermDetails(
  db: AppDb,
  target: TermTarget,
  rows: TermDetailsRows,
  now: Date
): Promise<boolean> {
  return runSteps(
    db,
    sql`select 1 from ${insuranceTerms} where ${eq(insuranceTerms.id, target.termId)}`,
    termStillFits(target, rows),
    termSteps(target, rows, now)
  );
}

export function savePolicyDetails(
  db: AppDb,
  policy: { policyId: string; userId: string },
  write: PolicyDetailsWrite,
  now: Date
): Promise<boolean> {
  const steps: Step[] = [];
  if (write.drivers) {
    const drivers = write.drivers;
    steps.push({
      name: 'cleared_drivers',
      run: (gate) =>
        sql`delete from ${insurancePolicyDrivers} where ${eq(insurancePolicyDrivers.policyId, policy.policyId)} and ${gate}`,
    });
    if (drivers.length > 0) {
      steps.push({
        name: 'saved_drivers',
        run: (gate, after) =>
          insertRowsWhere(insurancePolicyDrivers, drivers, sql`${gate} and ${after}`),
      });
    }
  }
  steps.push({
    name: 'touched_policy',
    run: (gate) =>
      sql`update ${insurancePolicies} set ${updateSet(insurancePolicies, { ...write.contacts, updatedAt: now })} where ${eq(insurancePolicies.id, policy.policyId)} and ${gate}`,
  });
  return runSteps(
    db,
    sql`select 1 from ${insurancePolicies} where ${eq(insurancePolicies.id, policy.policyId)}`,
    sql`exists (select 1 from ${insurancePolicies} where ${and(eq(insurancePolicies.id, policy.policyId), eq(insurancePolicies.userId, policy.userId))})`,
    steps
  );
}

export async function assertNoCoverageLeftBehind(
  tx: AppHandle,
  termId: string,
  vehicleIds: string[]
): Promise<void> {
  const [left] = await tx
    .select({ id: insuranceCoverages.id })
    .from(insuranceCoverages)
    .where(
      and(
        eq(insuranceCoverages.termId, termId),
        isNotNull(insuranceCoverages.vehicleId),
        vehicleIds.length > 0 ? notInArray(insuranceCoverages.vehicleId, vehicleIds) : undefined
      )
    )
    .limit(1);
  if (left) {
    throw new ValidationError('Remove the coverages for a car before taking it off this term');
  }
}
