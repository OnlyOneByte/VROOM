import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const LEAVER =
  "INSERT INTO users (id, email, display_name, deletion_requested_at, deletion_due_at) VALUES ('u2', 'leaver@example.com', 'Leaver', 1700000000, 1700604800)";
const SEEDED_TABLES = ['users', 'vehicles', 'expenses'] as const;
const NEW_INDEXES = ['deletion_storage_notices_once_idx', 'deletion_storage_notices_leaver_idx'];

type Row = Record<string, unknown>;

describe('Migration 0068: deletion storage notices', () => {
  let db: Database;
  let before: Record<string, Row[]>;
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 68);
  const rowsOf = (table: string) => db.query(`SELECT * FROM ${table} ORDER BY id`).all() as Row[];

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0068_deletion_storage_notices');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run(LEAVER);
    before = Object.fromEntries(SEEDED_TABLES.map((table) => [table, rowsOf(table)]));
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the table with its indexes', () => {
    expect(getIndexNames(db, 'deletion_storage_notices')).toEqual(
      expect.arrayContaining(NEW_INDEXES)
    );
  });

  test('keeps the seeded accounts, cars and expenses as they were', () => {
    for (const table of SEEDED_TABLES) {
      expect(before[table]?.length, table).toBeGreaterThan(0);
      expect(rowsOf(table), table).toEqual(before[table] ?? []);
    }
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');
const PG_SEED = [
  "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')",
  "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)",
  "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('e1', 'v1', 'u1', 'fuel', 1700000000, 4550)",
  LEAVER,
];

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0040: deletion storage notices', () => {
  const pglites = pgliteScope();
  let db: PGlite;
  let before: Record<string, Row[]>;
  const rowsOf = async (table: string) =>
    (await db.query<Row>(`SELECT * FROM ${table} ORDER BY id`)).rows;

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === 40)?.tag).toBe(
      '0040_deletion_storage_notices'
    );
    for (const entry of journal.entries.filter((e) => e.idx < 40)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    for (const statement of PG_SEED) await db.exec(statement);
    before = {};
    for (const table of SEEDED_TABLES) before[table] = await rowsOf(table);
    for (const statement of pgStatements('0040_deletion_storage_notices')) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('adds the table with its indexes', async () => {
    const { rows } = await db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'deletion_storage_notices'"
    );
    expect(rows.map((row) => row.indexname)).toEqual(expect.arrayContaining(NEW_INDEXES));
  });

  test('keeps the seeded accounts, cars and expenses as they were', async () => {
    for (const table of SEEDED_TABLES) {
      expect(before[table]?.length, table).toBeGreaterThan(0);
      expect(await rowsOf(table), table).toEqual(before[table] ?? []);
    }
  });
});
