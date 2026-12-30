import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  getIndexNames,
  loadMigrations,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const SEED = [
  "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2', 'u1', 'Honda', 'Fit', 2019)",
  "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('e1', 'v1', 'u1', 'fuel', 1700000000, 4550)",
  "INSERT INTO insurance_policies (id, user_id, company) VALUES ('p1', 'u1', 'Acme Mutual')",
  "INSERT INTO insurance_terms (id, policy_id, start_date, end_date, status, cancelled_on, first_due_date, premium_total, payment_plan, created_at, updated_at) VALUES ('t1', 'p1', 1704067200, 1719792000, 'cancelled', 1711929600, 1704153600, 120000, 'monthly', 1700000000, 1700000100)",
  "INSERT INTO insurance_terms (id, policy_id, start_date, end_date, created_at, updated_at) VALUES ('t2', 'p1', 1719792000, 1735689600, 1700000200, 1700000300)",
  "INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position, premium_amount, added_on, removed_on, lienholder) VALUES ('t1', 'v1', 0, 60000, 1704067200, 1711929600, 'Bank One')",
  "INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position) VALUES ('t2', 'v2', 1)",
];

const SEEDED_TABLES = [
  'users',
  'vehicles',
  'expenses',
  'insurance_policies',
  'insurance_terms',
  'insurance_term_vehicles',
] as const;
const ORDER_BY: Record<string, string> = { insurance_term_vehicles: 'term_id, vehicle_id' };
const TERM_DAYS = ['start_day', 'end_day', 'cancelled_day', 'first_due_day'];
const TERM_VEHICLE_DAYS = ['added_day', 'removed_day'];
const DAY_TABLES = ['insurance_terms', 'insurance_term_vehicles'];

type Row = Record<string, unknown>;

const selectAll = (table: string) => `SELECT * FROM ${table} ORDER BY ${ORDER_BY[table] ?? 'id'}`;

const without = (rows: Row[], columns: string[]) =>
  rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)))
  );

const newColumnsOf = (table: string) =>
  table === 'insurance_terms'
    ? TERM_DAYS
    : table === 'insurance_term_vehicles'
      ? TERM_VEHICLE_DAYS
      : [];

describe('Migration 0069: insurance plain-day columns', () => {
  let db: Database;
  let before: Record<string, Row[]>;
  let indexesBefore: string[][];
  const indexesOf = () => DAY_TABLES.map((table) => getIndexNames(db, table).sort());
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 69);
  const rowsOf = (table: string) => db.query(selectAll(table)).all() as Row[];

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0069_insurance_plain_days');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    for (const statement of SEED) db.run(statement);
    before = Object.fromEntries(SEEDED_TABLES.map((table) => [table, rowsOf(table)]));
    indexesBefore = indexesOf();
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the nullable day columns and no index', () => {
    expect(getColumnNames(db, 'insurance_terms')).toEqual(expect.arrayContaining(TERM_DAYS));
    expect(getColumnNames(db, 'insurance_term_vehicles')).toEqual(
      expect.arrayContaining(TERM_VEHICLE_DAYS)
    );
    for (const table of DAY_TABLES) {
      const info = db.query(`PRAGMA table_info('${table}')`).all() as {
        name: string;
        type: string;
        notnull: number;
      }[];
      for (const column of info.filter((c) => newColumnsOf(table).includes(c.name))) {
        expect(column.type.toLowerCase(), column.name).toBe('text');
        expect(column.notnull, column.name).toBe(0);
      }
    }
    expect(indexesBefore[0]).toContain('it_policy_end_date_idx');
    expect(indexesOf()).toEqual(indexesBefore);
  });

  test('keeps every legacy value and leaves the new columns empty', () => {
    for (const table of SEEDED_TABLES) {
      const after = rowsOf(table);
      expect(before[table]?.length, table).toBeGreaterThan(0);
      expect(without(after, newColumnsOf(table)), table).toEqual(before[table] ?? []);
      for (const row of after) {
        for (const column of newColumnsOf(table)) expect(row[column], column).toBeNull();
      }
    }
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');
const PG_TAG = '0041_insurance_plain_days';

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0041: insurance plain-day columns', () => {
  const pglites = pgliteScope();
  let db: PGlite;
  let before: Record<string, Row[]>;
  let indexesBefore: string[];
  const rowsOf = async (table: string) => (await db.query<Row>(selectAll(table))).rows;
  const indexesOf = async () =>
    (
      await db.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename IN (${DAY_TABLES.map((t) => `'${t}'`).join(', ')}) ORDER BY indexname`
      )
    ).rows.map((row) => row.indexdef);

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === 41)?.tag).toBe(PG_TAG);
    for (const entry of journal.entries.filter((e) => e.idx < 41)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    for (const statement of SEED) await db.exec(statement);
    before = {};
    for (const table of SEEDED_TABLES) before[table] = await rowsOf(table);
    indexesBefore = await indexesOf();
    for (const statement of pgStatements(PG_TAG)) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('adds the nullable text day columns and no index', async () => {
    const { rows } = await db.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name IN ('insurance_terms', 'insurance_term_vehicles') AND column_name LIKE '%\\_day'"
    );
    expect(rows.map((row) => `${row.table_name}.${row.column_name}`).sort()).toEqual(
      [
        ...TERM_DAYS.map((column) => `insurance_terms.${column}`),
        ...TERM_VEHICLE_DAYS.map((column) => `insurance_term_vehicles.${column}`),
      ].sort()
    );
    for (const row of rows) {
      expect(row.data_type).toBe('text');
      expect(row.is_nullable).toBe('YES');
    }
    expect(indexesBefore.join('\n')).toContain('it_policy_end_date_idx');
    expect(await indexesOf()).toEqual(indexesBefore);
  });

  test('keeps every legacy value and leaves the new columns empty', async () => {
    for (const table of SEEDED_TABLES) {
      const after = await rowsOf(table);
      expect(before[table]?.length, table).toBeGreaterThan(0);
      expect(without(after, newColumnsOf(table)), table).toEqual(before[table] ?? []);
      for (const row of after) {
        for (const column of newColumnsOf(table)) expect(row[column], column).toBeNull();
      }
    }
  });
});
