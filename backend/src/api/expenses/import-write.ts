import { and, eq, getTableColumns, inArray, type SQL, sql } from 'drizzle-orm';
import { insertSelectFields, rawAll, writerLock } from '../../db/dialect';
import type { AppDb, AppHandle } from '../../db/handle';
import { inAsyncTransaction } from '../../db/handle';
import { ownerCurrency as currencyOfOwner } from '../../db/row-locks';
import type { NewExpense } from '../../db/schema';
import { expenses } from '../../db/schema';
import { ConflictError } from '../../errors';
import { chunk, MAX_BIND_PARAMS, rowsPerInsert } from '../../utils/chunk';
import { nextUpdatedAtFor } from './updated-at';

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

export type ImportRow = NewExpense & { legacyClientId?: string; aliasClientId?: string };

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

function ownerCurrencyOf(userId: string, fallbackCurrency: string): SQL {
  return currencyOfOwner(userId, fallbackCurrency);
}

export type ImportCurrency = { seen: string; fallback: string };
export type ImportResult = { imported: number; duplicates: number };

function importInsert(
  batch: readonly NewExpense[],
  userId: string,
  currency: ImportCurrency,
  planStillHolds?: SQL
): SQL {
  const columns = sql.join(
    EXPENSE_COLUMNS.map((column) => sql.identifier(column.name)),
    sql`, `
  );
  const values = sql.join(
    batch.map(
      (row) => sql`(${sql.join(Object.values(insertSelectFields(expenses, row)), sql`, `)})`
    ),
    sql`, `
  );
  const ownerCurrency = ownerCurrencyOf(userId, currency.fallback);
  const guard = and(sql`${ownerCurrency} = ${currency.seen}`, planStillHolds);
  return sql`insert into ${expenses} (${columns}) select * from (values ${values}) as v where ${guard} on conflict (${sql.identifier('user_id')}, ${sql.identifier('client_id')}) where ${sql.identifier('client_id')} is not null do nothing returning ${sql.identifier('id')}`;
}

async function insertImportBatch(
  db: AppHandle,
  batch: readonly NewExpense[],
  userId: string,
  currency: ImportCurrency
): Promise<number> {
  const inserted = await rawAll<{ id: string }>(db, importInsert(batch, userId, currency));
  if (inserted.length === 0) {
    const ownerCurrency = ownerCurrencyOf(userId, currency.fallback);
    const [now] = await rawAll<{ currency: string }>(db, sql`select ${ownerCurrency} as currency`);
    if (now?.currency !== currency.seen) {
      throw new ConflictError(
        'The currency changed while this was being saved. Reload and try again'
      );
    }
  }
  return inserted.length;
}

const importLockKey = (userId: string) => `expense-import:${userId}`;

const IMPORT_KEYS_PER_ROW = 3;

function fitsOneImportWrite(rows: readonly ImportRow[]): boolean {
  const params = rows.length * (EXPENSE_COLUMNS.length + IMPORT_KEYS_PER_ROW);
  return rows.length <= IMPORT_ROWS_PER_INSERT && params < MAX_BIND_PARAMS;
}

export function storedKeysUnchanged(
  userId: string,
  wanted: readonly string[],
  stored: ReadonlySet<string>
): SQL | undefined {
  const ofUser = (keys: string[]) =>
    sql`from ${expenses} where ${and(eq(expenses.userId, userId), inArray(expenses.clientId, keys))}`;
  const kept = [...stored];
  const absent = wanted.filter((key) => !stored.has(key));
  return and(
    kept.length > 0 ? sql`(select count(*) ${ofUser(kept)}) = ${kept.length}` : undefined,
    absent.length > 0 ? sql`not exists (select 1 ${ofUser(absent)})` : undefined
  );
}

interface Pipelining {
  pipeline(lock: SQL, write: SQL): Promise<Record<string, unknown>[]>;
}

async function writeUnderImportLock(db: AppDb, userId: string, write: SQL): Promise<number> {
  const lock = writerLock(importLockKey(userId));
  if (!lock) return (await rawAll(db, write)).length;
  return (await (db as unknown as Pipelining).pipeline(lock, write)).length;
}

async function importInOneWrite(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult | null> {
  if (inAsyncTransaction() || !fitsOneImportWrite(rows)) return null;
  const stored = await storedImportKeys(db, userId, rows);
  const plan = planImport(rows, userId, new Set(stored));
  if (plan.upgrades.length > 0) return null;
  if (plan.inserts.length === 0) return { imported: 0, duplicates: rows.length };
  const unchanged = storedKeysUnchanged(userId, importKeysOf(rows), stored);
  const write = importInsert(plan.inserts, userId, currency, unchanged);
  const imported = await writeUnderImportLock(db, userId, write);
  return imported === 0 ? null : { imported, duplicates: rows.length - imported };
}

async function importUnderLock(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  return await db.transaction(async (tx) => {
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

export async function importExpenseRows(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  return (
    (await importInOneWrite(db, rows, userId, currency)) ??
    (await importUnderLock(db, rows, userId, currency))
  );
}
