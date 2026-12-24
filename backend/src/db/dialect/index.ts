import {
  type Column,
  getTableColumns,
  getTableName,
  is,
  SQL,
  type SQLWrapper,
  sql,
  type Table,
} from 'drizzle-orm';
import type { AppHandle } from '../handle';
import { ACTIVE_DIALECT } from './active';
import { DATABASES, type DbErrorKind, type DialectName } from './registry';
import type { DialectSql, JsonEdits } from './sql';

export type { DbErrorKind } from './registry';
export {
  type DialectSql,
  type JsonArrayEntries,
  type JsonEdits,
  type JsonType,
  sqlTrue,
} from './sql';

const DIALECT_NAMES = Object.keys(DATABASES) as DialectName[];

export const DIALECT_SQL = Object.fromEntries(
  DIALECT_NAMES.map((name) => [name, DATABASES[name].sql])
) as Record<DialectName, DialectSql>;

const active = DIALECT_SQL[ACTIVE_DIALECT];

export const {
  extractMonth,
  formatYearMonth,
  toDateTimeString,
  jsonArraySome,
  jsonArrayIsEmpty,
  leftJoinJsonArrayElements,
  typedParam,
  jsonMergePatch,
  jsonAddMissingEntries,
  writerLock,
  jsonAggregate,
  jsonTuple,
  jsonRecord,
  jsonEquals,
  orderedJson,
  jsonObjectInString,
  jsonStringOf,
} = active;

export const jsonEdits: JsonEdits = active;

export function insertionOrder(table: Table, id: Column): SQL {
  return DATABASES[ACTIVE_DIALECT].capabilities.insertionOrder === 'rowid'
    ? sql`${sql.identifier(getTableName(table))}.rowid`
    : sql`${id}`;
}

export function sqlFalse(): SQL {
  return sql`FALSE`;
}

export function aliasedColumns(table: Table, prefix: string): SQL {
  return sql.join(
    Object.values(getTableColumns(table)).map(
      (column, i) => sql`${column} as ${sql.raw(`${prefix}${i}`)}`
    ),
    sql`, `
  );
}

export function nullColumns(table: Table): SQL {
  return sql.raw(
    Object.keys(getTableColumns(table))
      .map(() => 'null')
      .join(', ')
  );
}

export function decodeAliased<T>(table: Table, row: Record<string, unknown>, prefix: string): T {
  const entries = Object.entries(getTableColumns(table)).map(([name, column], i) => {
    const raw = row[`${prefix}${i}`];
    return [name, raw === null || raw === undefined ? null : column.mapFromDriverValue(raw)];
  });
  return Object.fromEntries(entries) as T;
}

const NO_DEFAULT = Symbol('no default');

function columnDefault(column: Column): unknown {
  const hasStatic = column.default !== null && column.default !== undefined;
  if (hasStatic && ACTIVE_DIALECT !== 'pg') return column.default;
  if (column.defaultFn !== undefined) return column.defaultFn();
  if (!column.default && column.onUpdateFn !== undefined) return column.onUpdateFn();
  if (hasStatic) return column.default;
  return NO_DEFAULT;
}

export function typed(value: SQL, column: Column): SQL {
  return ACTIVE_DIALECT === 'pg' ? sql`cast(${value} as ${sql.raw(column.getSQLType())})` : value;
}

export function insertSelectFields(
  table: Table,
  data: Record<string, unknown>
): Record<string, SQL> {
  const fields: Record<string, SQL> = {};
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    const value = data[key] === undefined ? columnDefault(column) : data[key];
    if (value === NO_DEFAULT) fields[key] = typed(sql`null`, column);
    else if (is(value, SQL)) fields[key] = value;
    else fields[key] = typed(sql`${sql.param(value, column)}`, column);
  }
  return fields;
}

export function insertSelect(table: Table, data: Record<string, unknown>, from: SQL): SQL {
  const columns = Object.values(getTableColumns(table)).map((column) =>
    sql.identifier(column.name)
  );
  const values = Object.values(insertSelectFields(table, data));
  return sql`insert into ${table} (${sql.join(columns, sql`, `)}) select ${sql.join(values, sql`, `)} ${from}`;
}

export function rawJsonValue<T>(value: unknown): T | null {
  if (value == null || value === '') return null;
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

interface SqliteQueryable {
  all<T>(query: SQL): T[] | Promise<T[]>;
}

interface PgExecutable {
  execute(query: SQL): Promise<unknown[]>;
}

export async function rawAll<T>(db: AppHandle, query: SQL): Promise<T[]> {
  if (ACTIVE_DIALECT === 'pg') {
    return (await (db as unknown as PgExecutable).execute(query)) as T[];
  }
  return (db as unknown as SqliteQueryable).all<T>(query);
}

export async function refreshPlannerStats(db: AppHandle): Promise<void> {
  if (ACTIVE_DIALECT !== 'pg') return;
  await db.transaction(async (tx) => {
    await rawAll(tx, sql.raw("SET LOCAL lock_timeout = '2s'"));
    await rawAll(tx, sql.raw('ANALYZE expenses, odometer_entries, trips'));
  });
}

export function countNum(expression: SQLWrapper = sql`*`): SQL<number> {
  return sql<number>`count(${expression})`.mapWith(Number);
}

export function sumNum(expression: SQLWrapper): SQL<number> {
  return sql<number>`COALESCE(SUM(${expression}), 0)`.mapWith(Number);
}

export const UPKEEP_QUERIES = DATABASES.sqlite.upkeep;

const DRIVER_CODE_KINDS: Record<string, DbErrorKind> = Object.assign(
  {},
  ...DIALECT_NAMES.map((name) => DATABASES[name].errorCodes)
);

const SQLSTATE = /^\d{2}[0-9A-Z]{3}$/;

function codeOf(e: Error): string | undefined {
  const { code, errno } = e as Error & { code?: unknown; errno?: unknown };
  if (typeof code === 'string' && (code.startsWith('SQLITE_') || SQLSTATE.test(code))) return code;
  if (typeof errno === 'string' && SQLSTATE.test(errno)) return errno;
  return undefined;
}

// bun:sqlite and PGlite set `code`, Bun.sql sets `errno`; drizzle may wrap the driver error, so the cause chain is walked too.
function driverErrorCode(err: unknown): string | undefined {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const code = codeOf(e);
    if (code !== undefined) return code;
  }
  return undefined;
}

export function isDriverError(err: unknown): boolean {
  return driverErrorCode(err) !== undefined;
}

export function looksLikeDriverError(err: unknown): boolean {
  if (isDriverError(err)) return true;
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const code = (e as Error & { code?: unknown }).code;
    if (e.message.includes('SQLITE_')) return true;
    if (typeof code === 'string' && code.startsWith('ERR_POSTGRES')) return true;
  }
  return false;
}

export function classifyDbError(err: unknown): DbErrorKind | null {
  const code = driverErrorCode(err);
  if (code !== undefined) return DRIVER_CODE_KINDS[code] ?? null;
  if (!(err instanceof Error) || err.cause !== undefined) return null;
  if (err.message.includes('FOREIGN KEY constraint failed')) return 'foreign_key';
  if (err.message.includes('NOT NULL constraint failed')) return 'not_null';
  return null;
}
