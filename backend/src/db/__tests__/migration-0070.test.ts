import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigration, applyMigrationsUpTo, loadMigrations } from './migration-helpers';
import { pgliteScope } from './start-pglite';

const LOOKUP_COLUMNS = [
  ['expenses', 'paid_by_driver_id'],
  ['odometer_entries', 'driver_id'],
  ['trips', 'driver_id'],
  ['trip_drafts', 'driver_id'],
  ['vehicle_drivers', 'user_id'],
  ['trip_checkins', 'vehicle_id'],
  ['trip_checkins', 'user_id'],
  ['trip_checkins', 'created_by'],
] as const;

const NEW_INDEXES = [
  'expenses_paid_by_driver_idx',
  'odometer_driver_idx',
  'trips_driver_idx',
  'trip_drafts_driver_idx',
  'vehicle_drivers_user_idx',
  'trip_checkins_vehicle_idx',
  'trip_checkins_user_idx',
  'trip_checkins_created_by_idx',
];

const TABLES = [...new Set(LOOKUP_COLUMNS.map(([table]) => table))];
const DRIVER_CHILDREN = LOOKUP_COLUMNS.slice(0, 4);

const SEED = [
  "INSERT INTO users (id, email, display_name) VALUES ('u1', 'owner@example.com', 'Owner')",
  "INSERT INTO users (id, email, display_name) VALUES ('u2', 'driver@example.com', 'Driver')",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)",
  "INSERT INTO vehicle_drivers (id, vehicle_id, user_id, name, created_by, created_at) VALUES ('d1', 'v1', 'u2', 'Sam', 'u1', 1700000000)",
  "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, paid_by_driver_id) VALUES ('e1', 'v1', 'u1', 'fuel', 1700000000, 4550, 'd1')",
  "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, driver_id) VALUES ('o1', 'v1', 'u1', 12000, 1700000000, 'd1')",
  "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, driver_id) VALUES ('t1', 'v1', 'u1', 12000, 12040, 'business', 1700000000, 'd1')",
  "INSERT INTO trip_drafts (id, vehicle_id, user_id, created_by, start_odometer, purpose, driver_id, started_at) VALUES ('td1', 'v1', 'u1', 'u2', 12040, 'personal', 'd1', 1700003600)",
  "INSERT INTO trip_checkins (id, vehicle_id, user_id, created_by, trip_id, recorded_at, lat_e6, lng_e6, loc_precision, kind) VALUES ('c1', 'v1', 'u1', 'u2', 'td1', 1700003700, 40712800, -74006000, 'exact', 'manual')",
];

type Row = Record<string, unknown>;

const selectAll = (table: string) => `SELECT * FROM ${table} ORDER BY id`;

function sqliteRows<T = Row>(db: Database, query: string, ...params: string[]): T[] {
  const statement = db.prepare(query);
  try {
    return statement.all(...params) as T[];
  } finally {
    statement.finalize();
  }
}

interface SqliteIndex {
  name: string;
  unique: number;
  partial: number;
}

function sqliteLeadingIndexes(db: Database, table: string, column: string): SqliteIndex[] {
  const indexes = sqliteRows<SqliteIndex>(db, `PRAGMA index_list('${table}')`);
  return indexes.filter((index) => {
    const info = sqliteRows<{ seqno: number; name: string }>(
      db,
      `PRAGMA index_info('${index.name}')`
    );
    return info.find((entry) => entry.seqno === 0)?.name === column;
  });
}

function sqliteIndexNames(db: Database): string[] {
  return TABLES.flatMap((table) =>
    sqliteRows<SqliteIndex>(db, `PRAGMA index_list('${table}')`).map((index) => index.name)
  ).sort();
}

function sqliteColumns(db: Database): Row[] {
  return TABLES.flatMap((table) => sqliteRows<Row>(db, `PRAGMA table_info('${table}')`));
}

function driverDeletePlan(db: Database): string[] {
  const plan = sqliteRows<{ detail: string }>(
    db,
    'EXPLAIN QUERY PLAN DELETE FROM vehicle_drivers WHERE id = ?',
    'd1'
  );
  return plan.map((step) => step.detail);
}

const scansOf = (table: string, plan: string[]) =>
  plan.filter((detail) => detail === `SCAN ${table}` || detail.startsWith(`SCAN ${table} `));

const scansOfDriverChildren = (plan: string[]) =>
  DRIVER_CHILDREN.flatMap(([table]) => scansOf(table, plan));

const searchesByDriver = (table: string, column: string, plan: string[]) =>
  plan.filter(
    (detail) => detail.startsWith(`SEARCH ${table} USING `) && detail.endsWith(` (${column}=?)`)
  );

describe('Migration 0070: indexes on driver and check-in lookup columns', () => {
  let db: Database;
  let rowsBefore: Record<string, Row[]>;
  let indexesBefore: string[];
  let columnsBefore: Row[];
  let planBefore: string[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 70);
  const rowsOf = (table: string) => sqliteRows<Row>(db, selectAll(table));

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0070_fk_lookup_indexes');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    for (const statement of SEED) db.run(statement);
    rowsBefore = Object.fromEntries(TABLES.map((table) => [table, rowsOf(table)]));
    indexesBefore = sqliteIndexNames(db);
    columnsBefore = sqliteColumns(db);
    planBefore = driverDeletePlan(db);
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('each lookup column leads a plain, non-partial index', () => {
    for (const [table, column] of LOOKUP_COLUMNS) {
      const plain = sqliteLeadingIndexes(db, table, column).filter(
        (index) => index.unique === 0 && index.partial === 0
      );
      expect(plain.length, `${table}.${column}`).toBeGreaterThan(0);
    }
  });

  test('only adds the eight indexes and changes no column', () => {
    expect(indexesBefore).not.toEqual(expect.arrayContaining(NEW_INDEXES));
    expect(sqliteIndexNames(db)).toEqual([...indexesBefore, ...NEW_INDEXES].sort());
    expect(sqliteColumns(db)).toEqual(columnsBefore);
  });

  test('keeps every row', () => {
    for (const table of TABLES) {
      expect(rowsBefore[table]?.length, table).toBeGreaterThan(0);
      expect(rowsOf(table), table).toEqual(rowsBefore[table] ?? []);
    }
  });

  test('deleting a driver no longer scans expenses, odometer entries, trips or trip drafts', () => {
    expect(scansOfDriverChildren(planBefore).sort()).toEqual(
      DRIVER_CHILDREN.map(([table]) => `SCAN ${table}`).sort()
    );
    const planAfter = driverDeletePlan(db);
    expect(scansOfDriverChildren(planAfter)).toEqual([]);
    for (const [table, column] of DRIVER_CHILDREN) {
      expect(searchesByDriver(table, column, planAfter), table).toHaveLength(1);
    }
  });

  test('applying it again is a no-op', () => {
    const indexesAfter = sqliteIndexNames(db);
    applyMigration(db, migrations[position]);
    expect(sqliteIndexNames(db)).toEqual(indexesAfter);
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');
const PG_IDX = 42;
const PG_TAG = '0042_fk_lookup_indexes';

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

interface PgIndex {
  table_name: string;
  index_name: string;
  leading_column: string;
  is_unique: boolean;
  is_partial: boolean;
}

const TABLE_LIST = TABLES.map((table) => `'${table}'`).join(', ');

const PG_INDEXES = `SELECT t.relname AS table_name, ix.relname AS index_name, a.attname AS leading_column,
  i.indisunique AS is_unique, i.indpred IS NOT NULL AS is_partial
  FROM pg_index i
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_class ix ON ix.oid = i.indexrelid
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
  WHERE t.relname IN (${TABLE_LIST})
  ORDER BY ix.relname`;

const PG_COLUMNS = `SELECT table_name, column_name, data_type, is_nullable, column_default
  FROM information_schema.columns WHERE table_name IN (${TABLE_LIST})
  ORDER BY table_name, column_name`;

describe('Postgres migration 0042: indexes on driver and check-in lookup columns', () => {
  const pglites = pgliteScope();
  let db: PGlite;
  let rowsBefore: Record<string, Row[]>;
  let indexesBefore: PgIndex[];
  let columnsBefore: Row[];
  const rowsOf = async (table: string) => (await db.query<Row>(selectAll(table))).rows;
  const indexes = async () => (await db.query<PgIndex>(PG_INDEXES)).rows;
  const columns = async () => (await db.query<Row>(PG_COLUMNS)).rows;

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === PG_IDX)?.tag).toBe(PG_TAG);
    for (const entry of journal.entries.filter((e) => e.idx < PG_IDX)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    for (const statement of SEED) await db.exec(statement);
    rowsBefore = {};
    for (const table of TABLES) rowsBefore[table] = await rowsOf(table);
    indexesBefore = await indexes();
    columnsBefore = await columns();
    for (const statement of pgStatements(PG_TAG)) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('each lookup column leads a plain, non-partial index', async () => {
    const after = await indexes();
    for (const [table, column] of LOOKUP_COLUMNS) {
      const plain = after.filter(
        (index) =>
          index.table_name === table &&
          index.leading_column === column &&
          !index.is_unique &&
          !index.is_partial
      );
      expect(plain.length, `${table}.${column}`).toBeGreaterThan(0);
    }
  });

  test('only adds the eight indexes and changes no column', async () => {
    const names = (rows: PgIndex[]) => rows.map((row) => row.index_name).sort();
    expect(names(indexesBefore)).not.toEqual(expect.arrayContaining(NEW_INDEXES));
    expect(names(await indexes())).toEqual([...names(indexesBefore), ...NEW_INDEXES].sort());
    expect(await columns()).toEqual(columnsBefore);
  });

  test('keeps every row', async () => {
    for (const table of TABLES) {
      expect(rowsBefore[table]?.length, table).toBeGreaterThan(0);
      expect(await rowsOf(table), table).toEqual(rowsBefore[table] ?? []);
    }
  });

  test('applying it again is a no-op', async () => {
    const after = await indexes();
    for (const statement of pgStatements(PG_TAG)) await db.exec(statement);
    expect(await indexes()).toEqual(after);
  });
});
