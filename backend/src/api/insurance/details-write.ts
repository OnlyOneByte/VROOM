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
import { minorUnitScale, parsedToMinor } from '../../utils/money';
import { DEFAULT_CURRENCY } from '../settings/repository';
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
  assembleItems,
  decodeItems,
  type FullPolicy,
  type FullTerm,
  type InsuranceCoverage,
  type InsurancePolicyDriver,
  type InsuranceTermDiscount,
  POLICY_LAYOUT,
  policiesStatement,
  type Replaced,
  type WrittenKind,
  writtenRows,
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
  const save = createId();
  return input.coverages?.map(
    (c, i): InsuranceCoverage => ({
      id: `cov-${save}-${seq(i)}`,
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

type DiscountFields = Pick<InsuranceTermDiscount, 'label' | 'amount'>;

const sameDiscount = (a: DiscountFields, b: DiscountFields) =>
  a.label === b.label && a.amount === b.amount;

function discountRows(term: FullTerm, input: TermDetailsInput, scale: number, now: Date) {
  if (!input.discounts) return undefined;
  const save = createId();
  const unclaimed = new Map(term.discounts.map((d) => [d.id, d]));
  const claim = (d: InsuranceTermDiscount | undefined) => {
    if (d) unclaimed.delete(d.id);
    return d;
  };
  const namedById = input.discounts.map((d) => claim(d.id ? unclaimed.get(d.id) : undefined));
  return input.discounts.map((d, i): InsuranceTermDiscount => {
    const fields = { label: d.label, amount: minor(d.amount, scale) };
    const old = namedById[i] ?? claim([...unclaimed.values()].find((e) => sameDiscount(e, fields)));
    if (!old) {
      return {
        id: `disc-${save}-${seq(i)}`,
        termId: term.id,
        ...fields,
        createdAt: now,
        updatedAt: now,
      };
    }
    return sameDiscount(old, fields) ? old : { ...old, ...fields, updatedAt: now };
  });
}

const seconds = (d: Date | null) => (d ? Math.floor(d.getTime() / 1000) : null);
const ordered = (name: string) => sql`(select count(*) from ${sql.identifier(name)}) >= 0`;

const passed = sql`exists (select 1 from guard)`;
const guarded = (check: SQL) => sql`guard as (select 1 as ok where ${check})`;

interface PgWrite {
  parts: SQL[];
  replaced: Replaced;
  written: SQL[];
}

const pgWrite = (check: SQL): PgWrite => ({ parts: [guarded(check)], replaced: {}, written: [] });

function replaceRows(
  write: PgWrite,
  kind: WrittenKind,
  table: Table,
  owner: SQL,
  rows: Record<string, unknown>[]
): void {
  const gone = `gone_${kind}`;
  write.parts.push(
    sql`${sql.identifier(gone)} as (delete from ${table} where ${owner} and ${passed} returning 1)`
  );
  write.replaced[kind] = owner;
  if (rows.length === 0) return;
  const columns = Object.values(getTableColumns(table)).map((c) => sql.identifier(c.name));
  const when = sql`where ${ordered(gone)} and ${passed}`;
  const selects = rows.map(
    (row) => sql`select ${sql.join(Object.values(insertSelectFields(table, row)), sql`, `)} ${when}`
  );
  const insert = sql`insert into ${table} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)}`;
  write.parts.push(sql`${sql.identifier(`new_${kind}`)} as (${insert} returning *)`);
  write.written.push(writtenRows(kind, `new_${kind}`));
}

function updateRow(write: PgWrite, kind: WrittenKind, table: Table, sets: SQL, row: SQL): void {
  const name = `set_${kind}`;
  write.parts.push(
    sql`${sql.identifier(name)} as (update ${table} set ${sets} where ${row} and ${passed} returning *)`
  );
  write.replaced[kind] = row;
  write.written.push(writtenRows(kind, name));
}

type Rows = Record<string, unknown>[];

const policyRead = (policyId: string) => policiesStatement({ policyId });

function readBack({ parts, replaced, written }: PgWrite, policyId: string): SQL {
  const kept = policiesStatement({ policyId }, POLICY_LAYOUT, undefined, replaced);
  const rows = sql.join([kept, ...written], sql` union all `);
  return sql`with ${sql.join(parts, sql`, `)} select * from (${rows}) as saved where ${passed}`;
}

function pgTermStatement(
  check: SQL,
  target: TermTarget,
  cov?: InsuranceCoverage[],
  disc?: InsuranceTermDiscount[]
) {
  const termId = target.term.id;
  const write = pgWrite(check);
  if (cov) {
    replaceRows(write, 'cov', insuranceCoverages, eq(insuranceCoverages.termId, termId), cov);
    updateRow(
      write,
      'term',
      insuranceTerms,
      sql`deductible_amount = null, coverage_limit = null`,
      eq(insuranceTerms.id, termId)
    );
  }
  if (disc) {
    replaceRows(
      write,
      'disc',
      insuranceTermDiscounts,
      eq(insuranceTermDiscounts.termId, termId),
      disc
    );
  }
  return readBack(write, target.policy.id);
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

export interface SavedPolicy {
  policy: FullPolicy;
  scale: number;
}

function savedPolicy(rows: Rows): SavedPolicy {
  const { policies, currencies } = assembleItems(decodeItems(rows, POLICY_LAYOUT));
  const policy = policies[0] as FullPolicy;
  return {
    policy,
    scale: minorUnitScale(currencies.get(policy.userId) ?? DEFAULT_CURRENCY),
  };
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
  return savedPolicy(rows).policy;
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
  const write = pgWrite(policyStillWritable(policy));
  const sets = Object.entries(contacts).map(
    ([f, v]) => sql`${sql.identifier(CONTACT_COLUMNS[f as keyof typeof CONTACT_COLUMNS])} = ${v}`
  );
  if (sets.length > 0) {
    const touched = sql`updated_at = ${seconds(now)}`;
    updateRow(
      write,
      'pol',
      insurancePolicies,
      sql.join([...sets, touched], sql`, `),
      eq(insurancePolicies.id, policyId)
    );
  }
  if (drivers) {
    const owner = eq(insurancePolicyDrivers.policyId, policyId);
    replaceRows(write, 'drv', insurancePolicyDrivers, owner, drivers);
  }
  return readBack(write, policyId);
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

export async function replacePolicyDetails(
  loaded: SavedPolicy,
  input: PolicyDetailsInput,
  db: AppHandle = appContext().asyncDb
): Promise<SavedPolicy> {
  const { policy } = loaded;
  const now = wholeSeconds();
  const changes: PolicyChanges = {
    contacts: contactChanges(input),
    drivers: driverRows(policy, input, now),
    now,
  };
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
  return savedPolicy(rows);
}
