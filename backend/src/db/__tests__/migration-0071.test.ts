import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { applyMigration, applyMigrationsUpTo, loadMigrations } from './migration-helpers';
import { pgliteScope } from './start-pglite';

const TABLE = 'vehicle_transfers';
const NEW_INDEX = 'vehicle_transfers_vehicle_idx';
const PENDING_INDEX = 'vehicle_transfers_pending_idx';

const SEED = [
  "INSERT INTO users (id, email, display_name) VALUES ('u1', 'owner@example.com', 'Owner')",
  "INSERT INTO users (id, email, display_name) VALUES ('u2', 'buyer@example.com', 'Buyer')",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2', 'u1', 'Honda', 'Civic', 2020)",
  "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at, created_at) VALUES ('vt1', 'v1', 'Camry', 'u1', 'u2', 'pending', 1700600000, 1700000000)",
  "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at, decided_at, created_at) VALUES ('vt2', 'v1', 'Camry', 'u1', 'u2', 'declined', 1700500000, 1700100000, 1699900000)",
  "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at, created_at) VALUES ('vt3', 'v2', 'Civic', 'u1', 'u2', 'pending', 1700600000, 1700000000)",
];

type Row = Record<string, unknown>;

const SELECT_TRANSFERS = `SELECT * FROM ${TABLE} ORDER BY id`;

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

function sqliteIndexes(db: Database): SqliteIndex[] {
  return sqliteRows<SqliteIndex>(db, `PRAGMA index_list('${TABLE}')`);
}

function sqliteIndexColumns(db: Database, index: string): string[] {
  return sqliteRows<{ seqno: number; name: string }>(db, `PRAGMA index_info('${index}')`)
    .sort((a, b) => a.seqno - b.seqno)
    .map((entry) => entry.name);
}

const sqliteIndexNames = (db: Database) =>
  sqliteIndexes(db)
    .map((index) => index.name)
    .sort();

function vehicleDeletePlan(db: Database): string[] {
  return sqliteRows<{ detail: string }>(
    db,
    'EXPLAIN QUERY PLAN DELETE FROM vehicles WHERE id = ?',
    'v1'
  ).map((step) => step.detail);
}

const transferScans = (plan: string[]) =>
  plan.filter((detail) => detail === `SCAN ${TABLE}` || detail.startsWith(`SCAN ${TABLE} `));

const TRANSFER_SEARCH = new RegExp(
  `^SEARCH ${TABLE} USING (COVERING )?INDEX ${NEW_INDEX} \\(vehicle_id=\\?\\)$`
);

const transferSearchesByVehicle = (plan: string[]) =>
  plan.filter((detail) => TRANSFER_SEARCH.test(detail));

describe('Migration 0071: plain index on vehicle_transfers.vehicle_id', () => {
  let db: Database;
  let rowsBefore: Row[];
  let indexesBefore: SqliteIndex[];
  let columnsBefore: Row[];
  let planBefore: string[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 71);
  const columns = () => sqliteRows<Row>(db, `PRAGMA table_info('${TABLE}')`);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0071_vehicle_transfers_vehicle_idx');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    for (const statement of SEED) db.run(statement);
    rowsBefore = sqliteRows<Row>(db, SELECT_TRANSFERS);
    indexesBefore = sqliteIndexes(db);
    columnsBefore = columns();
    planBefore = vehicleDeletePlan(db);
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds a plain, non-partial, non-unique index led by vehicle_id', () => {
    const added = sqliteIndexes(db).find((index) => index.name === NEW_INDEX);
    expect(added).toMatchObject({ unique: 0, partial: 0 });
    expect(sqliteIndexColumns(db, NEW_INDEX)).toEqual(['vehicle_id']);
  });

  test('only adds the index, keeps the pending index and changes no column', () => {
    expect(indexesBefore.map((index) => index.name)).not.toContain(NEW_INDEX);
    expect(sqliteIndexNames(db)).toEqual(
      [...indexesBefore.map((index) => index.name), NEW_INDEX].sort()
    );
    expect(sqliteIndexes(db).find((index) => index.name === PENDING_INDEX)).toMatchObject({
      unique: 1,
      partial: 1,
    });
    expect(sqliteIndexColumns(db, PENDING_INDEX)).toEqual(['vehicle_id']);
    expect(columns()).toEqual(columnsBefore);
  });

  test('keeps every row', () => {
    expect(rowsBefore).toHaveLength(3);
    expect(sqliteRows<Row>(db, SELECT_TRANSFERS)).toEqual(rowsBefore);
  });

  test('deleting a car no longer scans vehicle_transfers', () => {
    expect(transferScans(planBefore)).toEqual([`SCAN ${TABLE}`]);
    const planAfter = vehicleDeletePlan(db);
    expect(transferScans(planAfter)).toEqual([]);
    expect(transferSearchesByVehicle(planAfter)).toHaveLength(1);
  });

  test('deleting a car still clears the vehicle on its transfers', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(
      sqliteRows<Row>(db, `SELECT id, vehicle_id AS vehicle FROM ${TABLE} ORDER BY id`)
    ).toEqual([
      { id: 'vt1', vehicle: null },
      { id: 'vt2', vehicle: null },
      { id: 'vt3', vehicle: 'v2' },
    ]);
  });

  test('applying it again is a no-op', () => {
    const indexesAfter = sqliteIndexNames(db);
    applyMigration(db, migrations[position]);
    expect(sqliteIndexNames(db)).toEqual(indexesAfter);
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');
const PG_IDX = 43;
const PG_TAG = '0043_vehicle_transfers_vehicle_idx';

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

interface PgIndex {
  index_name: string;
  index_columns: string[];
  is_unique: boolean;
  is_partial: boolean;
}

const EXPRESSION_KEY = '<expression>';

const PG_INDEXES = `SELECT ix.relname AS index_name,
  ARRAY(SELECT COALESCE(a.attname::text, '${EXPRESSION_KEY}')
    FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
    LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
    ORDER BY k.ord) AS index_columns,
  i.indisunique AS is_unique, i.indpred IS NOT NULL AS is_partial
  FROM pg_index i
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_class ix ON ix.oid = i.indexrelid
  WHERE t.relname = '${TABLE}'
  ORDER BY ix.relname`;

const PG_COLUMNS = `SELECT column_name, data_type, is_nullable, column_default
  FROM information_schema.columns WHERE table_name = '${TABLE}'
  ORDER BY column_name`;

describe('Postgres migration 0043: plain index on vehicle_transfers.vehicle_id', () => {
  const pglites = pgliteScope();
  let db: PGlite;
  let rowsBefore: Row[];
  let indexesBefore: PgIndex[];
  let columnsBefore: Row[];
  const rows = async () => (await db.query<Row>(SELECT_TRANSFERS)).rows;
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
    rowsBefore = await rows();
    indexesBefore = await indexes();
    columnsBefore = await columns();
    for (const statement of pgStatements(PG_TAG)) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('adds a plain, non-partial, non-unique index led by vehicle_id', async () => {
    expect((await indexes()).find((index) => index.index_name === NEW_INDEX)).toEqual({
      index_name: NEW_INDEX,
      index_columns: ['vehicle_id'],
      is_unique: false,
      is_partial: false,
    });
  });

  test('reports an expression key in its position, so a leading expression is not hidden', async () => {
    await db.exec(`CREATE INDEX probe_expression_idx ON ${TABLE} ((length(status)), vehicle_id)`);
    expect((await indexes()).find((index) => index.index_name === 'probe_expression_idx')).toEqual({
      index_name: 'probe_expression_idx',
      index_columns: [EXPRESSION_KEY, 'vehicle_id'],
      is_unique: false,
      is_partial: false,
    });
  });

  test('only adds the index, keeps the pending index and changes no column', async () => {
    const names = (list: PgIndex[]) => list.map((index) => index.index_name).sort();
    expect(names(indexesBefore)).not.toContain(NEW_INDEX);
    expect(names(await indexes())).toEqual([...names(indexesBefore), NEW_INDEX].sort());
    expect((await indexes()).find((index) => index.index_name === PENDING_INDEX)).toEqual({
      index_name: PENDING_INDEX,
      index_columns: ['vehicle_id'],
      is_unique: true,
      is_partial: true,
    });
    expect(await columns()).toEqual(columnsBefore);
  });

  test('keeps every row', async () => {
    expect(rowsBefore).toHaveLength(3);
    expect(await rows()).toEqual(rowsBefore);
  });

  test('applying it again is a no-op', async () => {
    const after = await indexes();
    for (const statement of pgStatements(PG_TAG)) await db.exec(statement);
    expect(await indexes()).toEqual(after);
  });
});
