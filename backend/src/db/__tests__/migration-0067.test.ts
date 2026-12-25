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

const NOTICE =
  "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, level, is_read, created_at) VALUES ('n1', 'u1', 'v1', 'removed', 'Camry', NULL, NULL, FALSE, 1700000000000)";
const DUE =
  "UPDATE users SET deletion_requested_at = 1700000000, deletion_due_at = 1700604800 WHERE id = 'u1'";
const USER_COLUMNS = 'id, email, deletion_requested_at, deletion_due_at';

type Row = Record<string, unknown>;

describe('Migration 0067: account deletion purge', () => {
  let db: Database;
  let usersBefore: Row[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 67);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0067_account_deletion_purge');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run(DUE);
    db.run(NOTICE);
    usersBefore = db.query(`SELECT ${USER_COLUMNS} FROM users`).all() as Row[];
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('indexes the deletion queue and keeps every account as it was', () => {
    expect(getIndexNames(db, 'users')).toContain('users_deletion_due_idx');
    expect(db.query(`SELECT ${USER_COLUMNS} FROM users`).all()).toEqual(usersBefore);
  });

  test('a notification about a car still goes with the car', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id FROM share_notifications').all()).toEqual([]);
  });

  test('a notification still needs its car', () => {
    expect(() =>
      db.run(
        "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, created_at) VALUES ('n2', 'u1', NULL, 'removed', 'Camry', 1700000000000)"
      )
    ).toThrow();
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0039: account deletion purge', () => {
  const pglites = pgliteScope();
  let db: PGlite;

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === 39)?.tag).toBe(
      '0039_account_deletion_purge'
    );
    for (const entry of journal.entries.filter((e) => e.idx < 39)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    await db.exec(
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')"
    );
    await db.exec(DUE);
    for (const statement of pgStatements('0039_account_deletion_purge')) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('indexes the deletion queue and keeps the account as it was', async () => {
    const indexes = await db.query<Row>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'users' AND indexname = 'users_deletion_due_idx'"
    );
    expect(indexes.rows).toEqual([{ indexname: 'users_deletion_due_idx' }]);
    const rows = await db.query<Row>(
      'SELECT id, deletion_requested_at::text AS requested, deletion_due_at::text AS due FROM users'
    );
    expect(rows.rows).toEqual([{ id: 'u1', requested: '1700000000', due: '1700604800' }]);
  });

  test('notifications still need their car and reminder', async () => {
    const rows = await db.query<Row>(
      "SELECT table_name, is_nullable FROM information_schema.columns WHERE (table_name = 'share_notifications' AND column_name = 'vehicle_id') OR (table_name = 'reminder_notifications' AND column_name = 'reminder_id') ORDER BY table_name"
    );
    expect(rows.rows).toEqual([
      { table_name: 'reminder_notifications', is_nullable: 'NO' },
      { table_name: 'share_notifications', is_nullable: 'NO' },
    ]);
  });
});
