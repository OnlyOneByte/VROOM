import { createId } from '@paralleldrive/cuid2';
import { eq, getTableColumns, type SQL, sql, type Table } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { insertSelectFields, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { writeUnderLocks } from '../../db/row-locks';
import {
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
} from '../../db/schema';
import { parsedToMinor } from '../../utils/money';
import {
  policyDetailLocks,
  policyStillWritable,
  refusePolicySave,
  refuseTermSave,
  type TermTarget,
  termDetailLocks,
  termStillWritable,
} from './details-guard';
import type { PolicyDetailsInput, TermDetailsInput } from './details-validation';
import {
  assemblePolicies,
  type FullPolicy,
  type FullTerm,
  type InsuranceCoverage,
  type InsurancePolicyDriver,
  type InsuranceTermDiscount,
  policiesStatement,
} from './read';

const MONEY = [
  'limitPerPerson',
  'limitPerAccident',
  'limitAmount',
  'limitPerDay',
  'deductible',
] as const;

const wholeSeconds = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const seq = (i: number) => String(i).padStart(3, '0');
const minor = (value: number | null | undefined, scale: number) =>
  value === null || value === undefined ? null : parsedToMinor(value, scale);

function coverageRows(term: FullTerm, input: TermDetailsInput, scale: number, now: Date) {
  return input.coverages?.map(
    (c, i): InsuranceCoverage => ({
      id: `cov-${term.id}-${seq(i)}`,
      termId: term.id,
      vehicleId: c.vehicleId,
      code: c.code,
      label: c.label || null,
      ...(Object.fromEntries(MONEY.map((f) => [f, minor(c[f], scale)])) as Pick<
        InsuranceCoverage,
        (typeof MONEY)[number]
      >),
      fromBefore: false,
      createdAt: now,
      updatedAt: now,
    })
  );
}

function discountRows(term: FullTerm, input: TermDetailsInput, scale: number, now: Date) {
  return input.discounts?.map(
    (d, i): InsuranceTermDiscount => ({
      id: `disc-${term.id}-${seq(i)}`,
      termId: term.id,
      label: d.label,
      amount: minor(d.amount, scale),
      createdAt: now,
      updatedAt: now,
    })
  );
}

const seconds = (d: Date | null) => (d ? Math.floor(d.getTime() / 1000) : null);
const ordered = (name: string) => sql`(select count(*) from ${sql.identifier(name)}) >= 0`;

const passed = sql`exists (select 1 from guard)`;
const guarded = (check: SQL) => sql`guard as (select 1 as ok where ${check})`;

function replaceStatement(table: SQL, owner: SQL, gone: string): SQL {
  return sql`${sql.identifier(gone)} as (delete from ${table} where ${owner} and ${passed} returning 1)`;
}

function insertAfter(gone: string, table: Table, rows: Record<string, unknown>[]): SQL[] {
  if (rows.length === 0) return [];
  const columns = Object.values(getTableColumns(table)).map((c) => sql.identifier(c.name));
  const when = sql`where ${ordered(gone)} and ${passed}`;
  const selects = rows.map(
    (row) => sql`select ${sql.join(Object.values(insertSelectFields(table, row)), sql`, `)} ${when}`
  );
  const insert = sql`insert into ${table} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)}`;
  return [sql`${sql.identifier(`new_${gone}`)} as (${insert} returning 1)`];
}

type Rows = Record<string, unknown>[];

const policyRead = (policyId: string) => policiesStatement({ policyId });

const readBack = (parts: SQL[], policyId: string) =>
  sql`with ${sql.join(parts, sql`, `)} select * from (${policyRead(policyId)}) as saved where ${passed}`;

function pgTermStatement(
  check: SQL,
  target: TermTarget,
  cov?: InsuranceCoverage[],
  disc?: InsuranceTermDiscount[]
) {
  const termId = target.term.id;
  const parts: SQL[] = [guarded(check)];
  if (cov) {
    parts.push(
      replaceStatement(sql`insurance_coverages`, sql`term_id = ${termId}`, 'gone_cov'),
      ...insertAfter('gone_cov', insuranceCoverages, cov),
      sql`legacy as (update insurance_terms set deductible_amount = null, coverage_limit = null where id = ${termId} and ${passed} returning 1)`
    );
  }
  if (disc) {
    parts.push(
      replaceStatement(sql`insurance_term_discounts`, sql`term_id = ${termId}`, 'gone_disc'),
      ...insertAfter('gone_disc', insuranceTermDiscounts, disc)
    );
  }
  return readBack(parts, target.policy.id);
}

async function passesInTransaction(db: AppHandle, check: SQL): Promise<boolean> {
  return (await rawAll(db, sql`select 1 as ok where ${check}`)).length > 0;
}

function writeTermRows(
  db: AppHandle,
  target: TermTarget,
  check: SQL,
  cov?: InsuranceCoverage[],
  disc?: InsuranceTermDiscount[]
): Promise<Rows> {
  const termId = target.term.id;
  return db.transaction(async (tx) => {
    if (!(await passesInTransaction(tx, check))) await refuseTermSave(tx, target);
    if (cov) {
      await tx.delete(insuranceCoverages).where(eq(insuranceCoverages.termId, termId));
      if (cov.length > 0) await tx.insert(insuranceCoverages).values(cov);
      await tx
        .update(insuranceTerms)
        .set({ deductibleAmount: null, coverageLimit: null })
        .where(eq(insuranceTerms.id, termId));
    }
    if (disc) {
      await tx.delete(insuranceTermDiscounts).where(eq(insuranceTermDiscounts.termId, termId));
      if (disc.length > 0) await tx.insert(insuranceTermDiscounts).values(disc);
    }
    return rawAll<Rows[number]>(tx, policyRead(target.policy.id));
  });
}

function withSavedTerm(
  rows: Rows,
  termId: string,
  cov?: InsuranceCoverage[],
  disc?: InsuranceTermDiscount[]
): FullPolicy {
  const policy = assemblePolicies(rows).policies[0] as FullPolicy;
  const saved = (term: FullTerm): FullTerm => ({
    ...term,
    ...(cov ? { coverages: cov, deductibleAmount: null, coverageLimit: null } : {}),
    ...(disc ? { discounts: disc } : {}),
  });
  return { ...policy, terms: policy.terms.map((t) => (t.id === termId ? saved(t) : t)) };
}

export async function replaceTermDetails(
  target: TermTarget,
  input: TermDetailsInput,
  db: AppHandle = appContext().asyncDb
): Promise<FullPolicy> {
  const { policy, term, scale } = target;
  const now = wholeSeconds();
  const cov = coverageRows(term, input, scale, now);
  const disc = discountRows(term, input, scale, now);
  if (!cov && !disc) return policy;
  const check = termStillWritable(target, input);
  let rows: Rows;
  if (dbCapabilities().oneStatement) {
    rows = await writeUnderLocks<Rows[number]>(
      db,
      termDetailLocks(target, input),
      pgTermStatement(check, target, cov, disc)
    );
    if (rows.length === 0) await refuseTermSave(db, target);
  } else {
    rows = await writeTermRows(db, target, check, cov, disc);
  }
  return withSavedTerm(rows, term.id, cov, disc);
}

const CONTACTS = ['claimsPhone', 'roadsidePhone', 'portalUrl'] as const;

type Contacts = Partial<Record<(typeof CONTACTS)[number], string | null>>;

function contactChanges(input: PolicyDetailsInput): Contacts {
  return Object.fromEntries(
    CONTACTS.filter((f) => input[f] !== undefined).map((f) => [f, input[f] || null])
  );
}

function driverRows(policy: FullPolicy, input: PolicyDetailsInput, now: Date) {
  return input.drivers?.map(
    (d, i): InsurancePolicyDriver => ({
      id: createId(),
      policyId: policy.id,
      name: d.name,
      relationship: d.relationship || null,
      excluded: d.excluded ?? false,
      position: i,
      createdAt: now,
      updatedAt: now,
    })
  );
}

const CONTACT_COLUMNS = {
  claimsPhone: 'claims_phone',
  roadsidePhone: 'roadside_phone',
  portalUrl: 'portal_url',
};

interface PolicyChanges {
  contacts: Contacts;
  drivers?: InsurancePolicyDriver[];
  now: Date;
}

function pgPolicyStatement(policy: FullPolicy, { contacts, drivers, now }: PolicyChanges) {
  const policyId = policy.id;
  const parts: SQL[] = [guarded(policyStillWritable(policy))];
  const sets = Object.entries(contacts).map(
    ([f, v]) => sql`${sql.identifier(CONTACT_COLUMNS[f as keyof typeof CONTACT_COLUMNS])} = ${v}`
  );
  if (sets.length > 0) {
    parts.push(
      sql`pol as (update insurance_policies set ${sql.join(sets, sql`, `)}, updated_at = ${seconds(now)} where id = ${policyId} and ${passed} returning 1)`
    );
  }
  if (drivers) {
    parts.push(
      replaceStatement(sql`insurance_policy_drivers`, sql`policy_id = ${policyId}`, 'gone_drv'),
      ...insertAfter('gone_drv', insurancePolicyDrivers, drivers)
    );
  }
  return readBack(parts, policyId);
}

function writePolicyRows(
  db: AppHandle,
  policy: FullPolicy,
  { contacts, drivers, now }: PolicyChanges
): Promise<Rows> {
  return db.transaction(async (tx) => {
    if (!(await passesInTransaction(tx, policyStillWritable(policy)))) {
      await refusePolicySave(tx, policy);
    }
    if (Object.keys(contacts).length > 0) {
      await tx
        .update(insurancePolicies)
        .set({ ...contacts, updatedAt: now })
        .where(eq(insurancePolicies.id, policy.id));
    }
    if (drivers) {
      await tx.delete(insurancePolicyDrivers).where(eq(insurancePolicyDrivers.policyId, policy.id));
      if (drivers.length > 0) await tx.insert(insurancePolicyDrivers).values(drivers);
    }
    return rawAll<Rows[number]>(tx, policyRead(policy.id));
  });
}

function withSavedDetails(rows: Rows, { contacts, drivers, now }: PolicyChanges): FullPolicy {
  const policy = assemblePolicies(rows).policies[0] as FullPolicy;
  return {
    ...policy,
    ...contacts,
    ...(Object.keys(contacts).length > 0 ? { updatedAt: now } : {}),
    ...(drivers ? { drivers } : {}),
  };
}

export async function replacePolicyDetails(
  policy: FullPolicy,
  input: PolicyDetailsInput,
  db: AppHandle = appContext().asyncDb
): Promise<FullPolicy> {
  const now = wholeSeconds();
  const changes: PolicyChanges = {
    contacts: contactChanges(input),
    drivers: driverRows(policy, input, now),
    now,
  };
  if (Object.keys(changes.contacts).length === 0 && !changes.drivers) return policy;
  let rows: Rows;
  if (dbCapabilities().oneStatement) {
    rows = await writeUnderLocks<Rows[number]>(
      db,
      policyDetailLocks(policy),
      pgPolicyStatement(policy, changes)
    );
    if (rows.length === 0) await refusePolicySave(db, policy);
  } else {
    rows = await writePolicyRows(db, policy, changes);
  }
  return withSavedDetails(rows, changes);
}
