import { createId } from '@paralleldrive/cuid2';
import { eq, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import {
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
} from '../../db/schema';
import { parsedToMinor } from '../../utils/money';
import type { PolicyDetailsInput, TermDetailsInput } from './details-validation';
import type {
  FullPolicy,
  FullTerm,
  InsuranceCoverage,
  InsurancePolicyDriver,
  InsuranceTermDiscount,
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
const json = (rows: object[]) => JSON.stringify(rows);
const ordered = (name: string) => sql`(select count(*) from ${sql.identifier(name)}) >= 0`;

function replaceStatement(table: SQL, owner: SQL, gone: string): SQL {
  return sql`${sql.identifier(gone)} as (delete from ${table} where ${owner} returning 1)`;
}

function pgTermStatement(
  termId: string,
  cov?: InsuranceCoverage[],
  disc?: InsuranceTermDiscount[]
) {
  const parts: SQL[] = [];
  if (cov) {
    const rows = cov.map((c) => ({ ...c, createdAt: seconds(c.createdAt) }));
    parts.push(
      replaceStatement(sql`insurance_coverages`, sql`term_id = ${termId}`, 'gone_cov'),
      sql`new_cov as (insert into insurance_coverages (id, term_id, vehicle_id, code, label, limit_per_person, limit_per_accident, limit_amount, limit_per_day, deductible, from_before, created_at, updated_at) select x."id", ${termId}, x."vehicleId", x."code", x."label", x."limitPerPerson", x."limitPerAccident", x."limitAmount", x."limitPerDay", x."deductible", false, x."createdAt", x."createdAt" from jsonb_to_recordset(${json(rows)}::jsonb) as x("id" text, "vehicleId" text, "code" text, "label" text, "limitPerPerson" bigint, "limitPerAccident" bigint, "limitAmount" bigint, "limitPerDay" bigint, "deductible" bigint, "createdAt" bigint) where ${ordered('gone_cov')} returning 1)`,
      sql`legacy as (update insurance_terms set deductible_amount = null, coverage_limit = null where id = ${termId} returning 1)`
    );
  }
  if (disc) {
    const rows = disc.map((d) => ({ ...d, createdAt: seconds(d.createdAt) }));
    parts.push(
      replaceStatement(sql`insurance_term_discounts`, sql`term_id = ${termId}`, 'gone_disc'),
      sql`new_disc as (insert into insurance_term_discounts (id, term_id, label, amount, created_at, updated_at) select x."id", ${termId}, x."label", x."amount", x."createdAt", x."createdAt" from jsonb_to_recordset(${json(rows)}::jsonb) as x("id" text, "label" text, "amount" bigint, "createdAt" bigint) where ${ordered('gone_disc')} returning 1)`
    );
  }
  return sql`with ${sql.join(parts, sql`, `)} select 1 as done`;
}

export async function replaceTermDetails(
  policy: FullPolicy,
  term: FullTerm,
  input: TermDetailsInput,
  scale: number
): Promise<FullPolicy> {
  const now = wholeSeconds();
  const cov = coverageRows(term, input, scale, now);
  const disc = discountRows(term, input, scale, now);
  if (!cov && !disc) return policy;
  const db = appContext().asyncDb;
  if (ACTIVE_DIALECT === 'pg') {
    await rawAll(db, pgTermStatement(term.id, cov, disc));
  } else {
    await db.transaction(async (tx) => {
      if (cov) {
        await tx.delete(insuranceCoverages).where(eq(insuranceCoverages.termId, term.id));
        if (cov.length > 0) await tx.insert(insuranceCoverages).values(cov);
        await tx
          .update(insuranceTerms)
          .set({ deductibleAmount: null, coverageLimit: null })
          .where(eq(insuranceTerms.id, term.id));
      }
      if (disc) {
        await tx.delete(insuranceTermDiscounts).where(eq(insuranceTermDiscounts.termId, term.id));
        if (disc.length > 0) await tx.insert(insuranceTermDiscounts).values(disc);
      }
    });
  }
  const next: FullTerm = {
    ...term,
    ...(cov ? { coverages: cov, deductibleAmount: null, coverageLimit: null } : {}),
    ...(disc ? { discounts: disc } : {}),
  };
  return { ...policy, terms: policy.terms.map((t) => (t.id === term.id ? next : t)) };
}

const CONTACTS = ['claimsPhone', 'roadsidePhone', 'portalUrl'] as const;

function contactChanges(input: PolicyDetailsInput) {
  return Object.fromEntries(
    CONTACTS.filter((f) => input[f] !== undefined).map((f) => [f, input[f] || null])
  ) as Partial<Record<(typeof CONTACTS)[number], string | null>>;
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

function pgPolicyStatement(
  policyId: string,
  contacts: ReturnType<typeof contactChanges>,
  drivers: InsurancePolicyDriver[] | undefined,
  now: Date
) {
  const parts: SQL[] = [];
  const sets = Object.entries(contacts).map(
    ([f, v]) => sql`${sql.identifier(CONTACT_COLUMNS[f as keyof typeof CONTACT_COLUMNS])} = ${v}`
  );
  if (sets.length > 0) {
    parts.push(
      sql`pol as (update insurance_policies set ${sql.join(sets, sql`, `)}, updated_at = ${seconds(now)} where id = ${policyId} returning 1)`
    );
  }
  if (drivers) {
    const rows = drivers.map((d) => ({ ...d, createdAt: seconds(d.createdAt) }));
    parts.push(
      replaceStatement(sql`insurance_policy_drivers`, sql`policy_id = ${policyId}`, 'gone_drv'),
      sql`new_drv as (insert into insurance_policy_drivers (id, policy_id, name, relationship, excluded, position, created_at, updated_at) select x."id", ${policyId}, x."name", x."relationship", x."excluded", x."position", x."createdAt", x."createdAt" from jsonb_to_recordset(${json(rows)}::jsonb) as x("id" text, "name" text, "relationship" text, "excluded" boolean, "position" integer, "createdAt" bigint) where ${ordered('gone_drv')} returning 1)`
    );
  }
  return sql`with ${sql.join(parts, sql`, `)} select 1 as done`;
}

export async function replacePolicyDetails(
  policy: FullPolicy,
  input: PolicyDetailsInput
): Promise<FullPolicy> {
  const now = wholeSeconds();
  const contacts = contactChanges(input);
  const drivers = driverRows(policy, input, now);
  if (Object.keys(contacts).length === 0 && !drivers) return policy;
  const db = appContext().asyncDb;
  if (ACTIVE_DIALECT === 'pg') {
    await rawAll(db, pgPolicyStatement(policy.id, contacts, drivers, now));
  } else {
    await db.transaction(async (tx) => {
      if (Object.keys(contacts).length > 0) {
        await tx
          .update(insurancePolicies)
          .set({ ...contacts, updatedAt: now })
          .where(eq(insurancePolicies.id, policy.id));
      }
      if (drivers) {
        await tx
          .delete(insurancePolicyDrivers)
          .where(eq(insurancePolicyDrivers.policyId, policy.id));
        if (drivers.length > 0) await tx.insert(insurancePolicyDrivers).values(drivers);
      }
    });
  }
  return {
    ...policy,
    ...contacts,
    ...(Object.keys(contacts).length > 0 ? { updatedAt: now } : {}),
    ...(drivers ? { drivers } : {}),
  };
}
