import { and, eq, getTableColumns, inArray, type SQL, sql } from 'drizzle-orm';
import { classifyDbError, insertSelectFields, rawAll, writerLock } from '../../db/dialect';
import { type AppDb, type AppHandle, inAsyncTransaction } from '../../db/handle';
import { ownerCurrency as currencyOfOwner } from '../../db/row-locks';
import type { NewExpense } from '../../db/schema';
import { expenses } from '../../db/schema';
import { ConflictError, DatabaseError } from '../../errors';
import { chunk, MAX_BIND_PARAMS, rowsPerInsert } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { nextUpdatedAtFor } from './updated-at';

export interface ImportCurrency {
  seen: string;
  fallback: string;
}

export interface ImportResult {
  imported: number;
  duplicates: number;
}

const CURRENCY_CHANGED = 'The currency changed while this was being saved. Reload and try again';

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

async function insertImportBatch(
  db: AppHandle,
  batch: readonly NewExpense[],
  userId: string,
  currency: ImportCurrency
): Promise<number> {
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
  const ownerCurrency = currencyOfOwner(userId, currency.fallback);
  const inserted = await rawAll<{ id: string }>(
    db,
    sql`insert into ${expenses} (${columns}) select * from (values ${values}) as v where ${ownerCurrency} = ${currency.seen} on conflict (${sql.identifier('user_id')}, ${sql.identifier('client_id')}) where ${sql.identifier('client_id')} is not null do nothing returning ${sql.identifier('id')}`
  );
  if (inserted.length === 0) {
    const [now] = await rawAll<{ currency: string }>(db, sql`select ${ownerCurrency} as currency`);
    if (now?.currency !== currency.seen) {
      throw new ConflictError(CURRENCY_CHANGED);
    }
  }
  return inserted.length;
}

function importInTransaction(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  return db.transaction(async (tx) => {
    const lock = writerLock(`expense-import:${userId}`);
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

interface Pipelining {
  pipeline(lock: SQL, write: SQL): Promise<Record<string, unknown>[]>;
}

const ROW_KEY_COLUMNS = ['legacy_client_id', 'alias_client_id', 'ord'];
const IMPORT_ROWS_PER_STATEMENT = rowsPerInsert(EXPENSE_COLUMNS.length + ROW_KEY_COLUMNS.length);
const IMPORT_NOW = sql.raw('(select at from import_now)');

function keysStayInTheirRow(rows: readonly ImportRow[]): boolean {
  const rowOfKey = new Map<string, number>();
  for (const [index, { clientId, legacyClientId, aliasClientId }] of rows.entries()) {
    if (!clientId) return false;
    for (const key of [clientId, legacyClientId, aliasClientId]) {
      if (!key) continue;
      if ((rowOfKey.get(key) ?? index) !== index) return false;
      rowOfKey.set(key, index);
    }
  }
  return true;
}

function fitsOneStatement(rows: readonly ImportRow[]): boolean {
  return (
    rows.length <= IMPORT_ROWS_PER_STATEMENT && !inAsyncTransaction() && keysStayInTheirRow(rows)
  );
}

function stampedRow(row: NewExpense, userId: string): Record<string, unknown> {
  return {
    ...row,
    userId,
    createdAt: row.createdAt === undefined ? IMPORT_NOW : row.createdAt,
    updatedAt: row.updatedAt === undefined ? IMPORT_NOW : row.updatedAt,
  };
}

function importRowValues(row: ImportRow, userId: string, ord: number): SQL {
  const { legacyClientId, aliasClientId, ...expense } = row;
  const fields = Object.values(insertSelectFields(expenses, stampedRow(expense, userId)));
  const keys = [
    sql`cast(${legacyClientId ?? null} as text)`,
    sql`cast(${aliasClientId ?? null} as text)`,
    sql`cast(${ord} as integer)`,
  ];
  return sql`(${sql.join([...fields, ...keys], sql`, `)})`;
}

function columnList(source?: string): SQL {
  const names = EXPENSE_COLUMNS.map((column) => sql.identifier(column.name));
  return sql.join(source ? names.map((name) => sql`${sql.raw(source)}.${name}`) : names, sql`, `);
}

function storedUnder(userId: string, key: string): SQL {
  return sql`exists (select 1 from ${expenses} as stored where stored.user_id = ${userId} and stored.client_id = import_rows.${sql.raw(key)})`;
}

function oneStatementImport(
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): SQL {
  const values = sql.join(
    rows.map((row, ord) => importRowValues(row, userId, ord)),
    sql`, `
  );
  const ownerCurrency = currencyOfOwner(userId, currency.fallback);
  return sql`with import_now as materialized (select cast(floor(extract(epoch from clock_timestamp())) as bigint) as at),
import_rows (${columnList()}, ${sql.raw(ROW_KEY_COLUMNS.join(', '))}) as (values ${values}),
import_plan as (select import_rows.*, ${storedUnder(userId, 'client_id')} as id_stored, ${storedUnder(userId, 'legacy_client_id')} as legacy_stored, ${storedUnder(userId, 'alias_client_id')} as alias_stored from import_rows),
import_inserts as (select * from import_plan where not (id_stored or legacy_stored or alias_stored)),
import_upgrades as (select legacy_client_id, client_id from import_plan where legacy_stored and not id_stored),
import_currency as (select ${ownerCurrency} = ${currency.seen} as ok),
upgraded as (update ${expenses} set client_id = import_upgrades.client_id, updated_at = greatest(${IMPORT_NOW}, coalesce((select max(stored.updated_at) from ${expenses} as stored where stored.user_id = ${userId} and stored.client_id in (select legacy_client_id from import_upgrades)), 0) + 1) from import_upgrades where ${expenses}.user_id = ${userId} and ${expenses}.client_id = import_upgrades.legacy_client_id and ((select ok from import_currency) or not exists (select 1 from import_inserts)) returning ${expenses}.id),
inserted as (insert into ${expenses} (${columnList()}) select ${columnList('import_inserts')} from import_inserts where (select ok from import_currency) order by ord on conflict (user_id, client_id) where client_id is not null do nothing returning id)
select (select count(*) from inserted) as imported, (select count(*) from import_inserts) as planned, (select ok from import_currency) as currency_ok`;
}

async function importInOneStatement(
  db: AppDb,
  lock: SQL,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  const write = oneStatementImport(rows, userId, currency);
  const [outcome] = await (db as unknown as Pipelining).pipeline(lock, write);
  const imported = Number(outcome?.imported ?? 0);
  if (Number(outcome?.planned ?? 0) > 0 && outcome?.currency_ok !== true) {
    throw new ConflictError(CURRENCY_CHANGED);
  }
  return { imported, duplicates: rows.length - imported };
}

function writeImport(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  const lock = writerLock(`expense-import:${userId}`);
  if (lock && fitsOneStatement(rows)) return importInOneStatement(db, lock, rows, userId, currency);
  return importInTransaction(db, rows, userId, currency);
}

export async function importExpenseRows(
  db: AppDb,
  rows: readonly ImportRow[],
  userId: string,
  currency: ImportCurrency
): Promise<ImportResult> {
  if (rows.length === 0) return { imported: 0, duplicates: 0 };
  try {
    return await writeImport(db, rows, userId, currency);
  } catch (error) {
    if (error instanceof ConflictError) throw error;
    if (classifyDbError(error) === 'unique') {
      logger.warn('Import hit a unique index', {
        userId,
        rowCount: rows.length,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ConflictError('These expenses changed during the import. Try the import again');
    }
    logger.error('Failed to import expenses', {
      userId,
      rowCount: rows.length,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DatabaseError('Failed to import expenses', error);
  }
}
