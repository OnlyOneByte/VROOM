import { and, eq, getTableColumns, inArray, type SQL, sql } from 'drizzle-orm';
import { insertSelectFields, rawAll, writerLock } from '../../db/dialect';
import type { AppDb, AppHandle } from '../../db/handle';
import { inAsyncTransaction } from '../../db/handle';
import { ownerCurrency } from '../../db/row-locks';
import type { NewExpense } from '../../db/schema';
import { expenses } from '../../db/schema';
import { ConflictError } from '../../errors';
import { chunk, MAX_BIND_PARAMS, rowsPerInsert } from '../../utils/chunk';
import { nextUpdatedAtFor } from './updated-at';

export type ImportRow = NewExpense & { legacyClientId?: string; aliasClientId?: string };

export interface ImportCurrency {
  seen: string;
  fallback: string;
}

export interface ImportResult {
  imported: number;
  duplicates: number;
}

interface ImportRowKeys {
  clientId?: string | null;
  legacyClientId?: string;
  aliasClientId?: string;
}

interface ImportKeySets {
  seen: Set<string>;
  stored: Set<string>;
}

function isImportDuplicate(row: ImportRowKeys, keys: ImportKeySets): boolean {
  const { clientId, legacyClientId, aliasClientId } = row;
  if (clientId && keys.seen.has(clientId)) return true;
  if (legacyClientId && keys.stored.has(legacyClientId)) return true;
  return !!aliasClientId && keys.stored.has(aliasClientId);
}

interface LegacyKeyUpgrade {
  from: string;
  to: string;
}

interface ImportPlan {
  inserts: NewExpense[];
  upgrades: LegacyKeyUpgrade[];
}

function planLegacyUpgrade(row: ImportRowKeys, keys: ImportKeySets): LegacyKeyUpgrade | null {
  const { clientId, legacyClientId } = row;
  if (!clientId || !legacyClientId || keys.seen.has(clientId)) return null;
  if (!keys.stored.has(legacyClientId)) return null;
  keys.stored.delete(legacyClientId);
  keys.seen.delete(legacyClientId);
  keys.stored.add(clientId);
  keys.seen.add(clientId);
  return { from: legacyClientId, to: clientId };
}

function planImport(rows: readonly ImportRow[], userId: string, stored: Set<string>): ImportPlan {
  const keys: ImportKeySets = { seen: new Set(stored), stored };
  const plan: ImportPlan = { inserts: [], upgrades: [] };
  for (const { legacyClientId, aliasClientId, ...row } of rows) {
    const rowKeys = { clientId: row.clientId, legacyClientId, aliasClientId };
    if (isImportDuplicate(rowKeys, keys)) {
      const upgrade = planLegacyUpgrade(rowKeys, keys);
      if (upgrade) plan.upgrades.push(upgrade);
      continue;
    }
    plan.inserts.push({ ...row, userId });
    if (row.clientId) keys.seen.add(row.clientId);
  }
  return plan;
}

function importKeysOf(rows: readonly ImportRow[]): string[] {
  const wanted = new Set<string>();
  for (const { clientId, legacyClientId, aliasClientId } of rows) {
    for (const key of [clientId, legacyClientId, aliasClientId]) if (key) wanted.add(key);
  }
  return [...wanted];
}

async function storedImportKeys(
  db: AppHandle,
  userId: string,
  rows: readonly ImportRow[]
): Promise<Set<string>> {
  const stored = new Set<string>();
  for (const batch of chunk(importKeysOf(rows), MAX_BIND_PARAMS - 1)) {
    const found = await db
      .select({ clientId: expenses.clientId })
      .from(expenses)
      .where(and(eq(expenses.userId, userId), inArray(expenses.clientId, batch)));
    for (const row of found) if (row.clientId) stored.add(row.clientId);
  }
  return stored;
}

const BIND_PARAMS_PER_UPGRADE = 3;
export const IMPORT_UPGRADES_PER_UPDATE = rowsPerInsert(BIND_PARAMS_PER_UPGRADE);

function upgradeBatchesWithoutKeyChains(
  upgrades: readonly LegacyKeyUpgrade[]
): LegacyKeyUpgrade[][] {
  const batches: LegacyKeyUpgrade[][] = [];
  let batch: LegacyKeyUpgrade[] = [];
  let keys = new Set<string>();
  for (const upgrade of upgrades) {
    const overlaps = keys.has(upgrade.from) || keys.has(upgrade.to);
    if (overlaps || batch.length === IMPORT_UPGRADES_PER_UPDATE) {
      batches.push(batch);
      batch = [];
      keys = new Set();
    }
    batch.push(upgrade);
    keys.add(upgrade.from).add(upgrade.to);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

async function upgradeLegacyKeys(
  tx: AppHandle,
  userId: string,
  batch: readonly LegacyKeyUpgrade[]
): Promise<void> {
  const froms = batch.map((upgrade) => upgrade.from);
  const scope = and(eq(expenses.userId, userId), inArray(expenses.clientId, froms));
  const renamed = sql.join(
    batch.map((upgrade) => sql`when ${upgrade.from} then ${upgrade.to}`),
    sql` `
  );
  await tx
    .update(expenses)
    .set({
      clientId: sql`case ${expenses.clientId} ${renamed} end`,
      updatedAt: await nextUpdatedAtFor(tx, scope),
    })
    .where(scope);
}

const EXPENSE_COLUMNS = Object.values(getTableColumns(expenses));
export const IMPORT_ROWS_PER_INSERT = rowsPerInsert(EXPENSE_COLUMNS.length + 1);

const KEY_PARAMS_PER_ROW = 3;
const IMPORT_ROWS_PER_STATEMENT = rowsPerInsert(EXPENSE_COLUMNS.length + KEY_PARAMS_PER_ROW + 1);

function currencyChanged(): ConflictError {
  return new ConflictError('The currency changed while this was being saved. Reload and try again');
}

const columnList = () =>
  sql.join(
    EXPENSE_COLUMNS.map((column) => sql.identifier(column.name)),
    sql`, `
  );

const rowValues = (row: Record<string, unknown>) =>
  sql.join(Object.values(insertSelectFields(expenses, row)), sql`, `);

async function insertImportBatch(
  db: AppHandle,
  batch: readonly NewExpense[],
  userId: string,
  currency: ImportCurrency
): Promise<number> {
  const values = sql.join(
    batch.map((row) => sql`(${rowValues(row)})`),
    sql`, `
  );
  const owner = ownerCurrency(userId, currency.fallback);
  const inserted = await rawAll<{ id: string }>(
    db,
    sql`insert into ${expenses} (${columnList()}) select * from (values ${values}) as v where ${owner} = ${currency.seen} on conflict (${sql.identifier('user_id')}, ${sql.identifier('client_id')}) where ${sql.identifier('client_id')} is not null do nothing returning ${sql.identifier('id')}`
  );
  if (inserted.length === 0) {
    const [now] = await rawAll<{ currency: string }>(db, sql`select ${owner} as currency`);
    if (now?.currency !== currency.seen) throw currencyChanged();
  }
  return inserted.length;
}

export const importLockKey = (userId: string) => `expense-import:${userId}`;

function importStepwise(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  return db.transaction(async (tx) => {
    const lock = writerLock(importLockKey(userId));
    if (lock) await rawAll(tx, lock);
    const plan = planImport(rows, userId, await storedImportKeys(tx, userId, rows));
    for (const batch of upgradeBatchesWithoutKeyChains(plan.upgrades))
      await upgradeLegacyKeys(tx, userId, batch);
    let imported = 0;
    for (const batch of chunk(plan.inserts, IMPORT_ROWS_PER_INSERT))
      imported += await insertImportBatch(tx, batch, userId, currency);
    return { imported, duplicates: rows.length - imported };
  });
}

function withoutKeyChains(rows: readonly ImportRow[]): boolean {
  const legacy = new Set(rows.map((row) => row.legacyClientId).filter(Boolean));
  return !rows.some((row) => row.clientId && legacy.has(row.clientId));
}

const keyOrNull = (key: string | null | undefined) => sql`cast(${key || null} as text)`;

function importKeyRows(rows: readonly ImportRow[]): SQL {
  const keyRows = rows.map(
    (row, i) =>
      sql`(${sql.raw(String(i + 1))}, ${keyOrNull(row.clientId)}, ${keyOrNull(row.legacyClientId)}, ${keyOrNull(row.aliasClientId)})`
  );
  return sql.join(keyRows, sql`, `);
}

const WAITED_MS = sql.raw(
  'extract(epoch from statement_timestamp() - transaction_timestamp()) * 1000'
);

const importClock = (startedAtMs: number) =>
  sql`import_clock(at) as (
  select cast(floor((cast(${startedAtMs} as numeric) + ${WAITED_MS}) / 1000) as bigint)
)`;

const STAMPED_AFTER_LOCK = sql`(select at from import_clock)`;

const orStampedAfterLock = (value: Date | null | undefined) =>
  value === undefined ? STAMPED_AFTER_LOCK : value;

function importValueRows(rows: readonly ImportRow[], userId: string): SQL {
  const valueRows = rows.map(({ legacyClientId: _l, aliasClientId: _a, ...row }, i) => {
    const values = rowValues({
      ...row,
      userId,
      createdAt: orStampedAfterLock(row.createdAt),
      updatedAt: orStampedAfterLock(row.updatedAt),
    });
    return sql`(${sql.raw(String(i + 1))}, ${values})`;
  });
  return sql.join(valueRows, sql`, `);
}

const SEEN = sql.raw('coalesce(k.client_id = any(w.seen), false)');
const LEGACY_STORED = sql.raw('coalesce(k.legacy_id = any(w.stored), false)');
const ALIAS_STORED = sql.raw('coalesce(k.alias_id = any(w.stored), false)');
const DUPLICATE = sql`(${SEEN} or ${LEGACY_STORED} or ${ALIAS_STORED})`;
const UPGRADE = sql`(k.client_id is not null and not ${SEEN} and ${LEGACY_STORED})`;

const PLAN_WALK = sql`walk(ord, stored, seen, action) as (
  select 0, keys, keys, cast(null as text) from stored_keys
  union all
  select k.ord,
    case when ${UPGRADE} then array_append(array_remove(w.stored, k.legacy_id), k.client_id) else w.stored end,
    case when ${UPGRADE} then array_append(array_remove(w.seen, k.legacy_id), k.client_id)
      when ${DUPLICATE} or k.client_id is null then w.seen
      else array_append(w.seen, k.client_id) end,
    case when ${UPGRADE} then 'upgrade' when ${DUPLICATE} then 'duplicate' else 'insert' end
  from walk w join import_keys k on k.ord = w.ord + 1
)`;

function lockedImportStatement(
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): SQL {
  const aliases = sql.raw(EXPENSE_COLUMNS.map((_, i) => `v${i}`).join(', '));
  const owner = ownerCurrency(userId, currency.fallback);
  return sql`with recursive
${importClock(Date.now())},
import_keys(ord, client_id, legacy_id, alias_id) as (values ${importKeyRows(rows)}),
stored_keys(keys) as (
  select coalesce(array_agg(stored.client_id), cast('{}' as text[])) from ${expenses} as stored
  where stored.user_id = ${userId} and stored.client_id in (
    select client_id from import_keys union select legacy_id from import_keys
    union select alias_id from import_keys)
),
${PLAN_WALK},
import_plan as (
  select k.ord, k.client_id, k.legacy_id, w.action from walk w join import_keys k on k.ord = w.ord
),
currency_gate(ok) as (
  select case when exists (select 1 from import_plan where action = 'insert')
    then ${owner} = ${currency.seen} else true end
),
upgraded as (
  update ${expenses} set
    client_id = p.client_id,
    updated_at = (
      select greatest(${STAMPED_AFTER_LOCK}, coalesce(max(prior.updated_at), 0) + 1)
      from ${expenses} as prior
      where prior.user_id = ${userId}
        and prior.client_id in (select legacy_id from import_plan where action = 'upgrade')
    )
  from import_plan p
  where p.action = 'upgrade' and ${expenses.userId} = ${userId}
    and ${expenses.clientId} = p.legacy_id and (select ok from currency_gate)
  returning 1
),
inserted as (
  insert into ${expenses} (${columnList()})
  select ${aliases} from (values ${importValueRows(rows, userId)}) as v(ord, ${aliases})
  join import_plan p on p.ord = v.ord
  where p.action = 'insert' and (select ok from currency_gate)
  order by v.ord
  on conflict (user_id, client_id) where client_id is not null do nothing
  returning 1
)
select
  (select ok from currency_gate) as currency_ok,
  (select count(*) from import_plan where action = 'insert') as planned,
  (select count(*) from inserted) as imported`;
}

interface Pipelining {
  pipeline(lock: SQL, write: SQL): Promise<Record<string, unknown>[]>;
}

async function importInOnePipeline(
  db: AppDb,
  lock: SQL,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  const write = lockedImportStatement(rows, userId, currency);
  const [outcome] = await (db as unknown as Pipelining).pipeline(lock, write);
  if (Number(outcome?.planned) > 0 && outcome?.currency_ok !== true) throw currencyChanged();
  const imported = Number(outcome?.imported ?? 0);
  return { imported, duplicates: rows.length - imported };
}

export function importExpenseRows(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  const lock = writerLock(importLockKey(userId));
  const onePipeline =
    lock !== null &&
    !inAsyncTransaction() &&
    rows.length <= IMPORT_ROWS_PER_STATEMENT &&
    withoutKeyChains(rows);
  if (onePipeline) return importInOnePipeline(db, lock, rows, userId, currency);
  return importStepwise(db, rows, userId, currency);
}
