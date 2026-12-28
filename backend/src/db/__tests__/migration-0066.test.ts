import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const NEW_USER_COLUMNS = ['deletion_due_at', 'deletion_requested_at'];
const NEW_EXPENSE_COLUMN = 'created_by_deleted_at';
const SCHEDULED = 'deletion_requested_at IS NOT NULL OR deletion_due_at IS NOT NULL';
const EXPENSE_COLUMNS =
  'id, vehicle_id, user_id, created_by, category, date, expense_amount, description, updated_at';

type Row = Record<string, unknown>;

describe('Migration 0066: account deletion', () => {
  let db: Database;
  let expensesBefore: Row[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 66);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0066_account_deletion');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run(
      "INSERT INTO users (id, email, display_name, disabled_at) VALUES ('u2', 'member@example.com', 'Member', 1700000100)"
    );
    db.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, description, updated_at) VALUES ('e2', 'v1', 'u1', 'u2', 'maintenance', 1700000200, 12000, 'Oil change', 1700000300)"
    );
    expensesBefore = db.query(`SELECT ${EXPENSE_COLUMNS} FROM expenses ORDER BY id`).all() as Row[];
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds nullable columns without defaults', () => {
    const info = (table: string, names: string[]) =>
      (
        db.query(`PRAGMA table_info(${table})`).all() as {
          name: string;
          notnull: number;
          dflt_value: unknown;
        }[]
      )
        .filter((column) => names.includes(column.name))
        .map(({ name, notnull, dflt_value }) => ({ name, notnull, dflt_value }))
        .sort((a, b) => a.name.localeCompare(b.name));
    expect(info('users', NEW_USER_COLUMNS)).toEqual(
      NEW_USER_COLUMNS.map((name) => ({ name, notnull: 0, dflt_value: null }))
    );
    expect(info('expenses', [NEW_EXPENSE_COLUMN])).toEqual([
      { name: NEW_EXPENSE_COLUMN, notnull: 0, dflt_value: null },
    ]);
  });

  test('no existing account is scheduled and existing expenses are unchanged', () => {
    expect(db.query(`SELECT count(*) AS n FROM users WHERE ${SCHEDULED}`).get()).toEqual({ n: 0 });
    expect(db.query('SELECT count(*) AS n FROM users').get()).toEqual({ n: 2 });
    expect(db.query(`SELECT ${EXPENSE_COLUMNS} FROM expenses ORDER BY id`).all()).toEqual(
      expensesBefore
    );
    expect(
      db.query(`SELECT count(*) AS n FROM expenses WHERE ${NEW_EXPENSE_COLUMN} IS NOT NULL`).get()
    ).toEqual({ n: 0 });
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0038: account deletion', () => {
  const pglites = pgliteScope();
  let db: PGlite;
  let expensesBefore: Row[];

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    const target = journal.entries.find((entry) => entry.idx === 38);
    expect(target?.tag).toBe('0038_account_deletion');
    for (const entry of journal.entries.filter((e) => e.idx < 38)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    await db.exec(
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User'), ('u2', 'member@example.com', 'Member')"
    );
    await db.exec(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
    );
    await db.exec(
      "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, description, updated_at) VALUES ('e1', 'v1', 'u1', NULL, 'fuel', 1700000000, 4550, NULL, 1700000050), ('e2', 'v1', 'u1', 'u2', 'maintenance', 1700000200, 12000, 'Oil change', 1700000300)"
    );
    expensesBefore = (await db.query<Row>(`SELECT ${EXPENSE_COLUMNS} FROM expenses ORDER BY id`))
      .rows;
    for (const statement of pgStatements('0038_account_deletion')) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('adds nullable columns without defaults', async () => {
    const rows = await db.query<Row>(
      `SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns WHERE (table_name = 'users' AND column_name IN ('deletion_due_at', 'deletion_requested_at')) OR (table_name = 'expenses' AND column_name = '${NEW_EXPENSE_COLUMN}') ORDER BY table_name, column_name`
    );
    expect(rows.rows).toEqual([
      {
        table_name: 'expenses',
        column_name: NEW_EXPENSE_COLUMN,
        is_nullable: 'YES',
        column_default: null,
      },
      ...NEW_USER_COLUMNS.map((column_name) => ({
        table_name: 'users',
        column_name,
        is_nullable: 'YES',
        column_default: null,
      })),
    ]);
  });

  test('no existing account is scheduled and existing expenses are unchanged', async () => {
    expect(
      (await db.query<Row>(`SELECT count(*)::int AS n FROM users WHERE ${SCHEDULED}`)).rows
    ).toEqual([{ n: 0 }]);
    expect((await db.query<Row>('SELECT count(*)::int AS n FROM users')).rows).toEqual([{ n: 2 }]);
    expect(
      (await db.query<Row>(`SELECT ${EXPENSE_COLUMNS} FROM expenses ORDER BY id`)).rows
    ).toEqual(expensesBefore);
    expect(
      (
        await db.query<Row>(
          `SELECT count(*)::int AS n FROM expenses WHERE ${NEW_EXPENSE_COLUMN} IS NOT NULL`
        )
      ).rows
    ).toEqual([{ n: 0 }]);
  });
});
