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

const NOTICE_COLUMNS =
  'id, user_id, vehicle_id, kind, vehicle_name, person_id, level, is_read, created_at';
const NOTICE =
  "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, level, is_read, created_at) VALUES ('n1', 'u1', 'v1', 'removed', 'Camry', NULL, NULL, FALSE, 1700000000000)";

type Row = Record<string, unknown>;

describe('Migration 0067: account deletion purge', () => {
  let db: Database;
  let noticesBefore: Row[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 67);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0067_account_deletion_purge');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run(NOTICE);
    noticesBefore = db.query(`SELECT ${NOTICE_COLUMNS} FROM share_notifications`).all() as Row[];
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('keeps existing notifications and lets one outlive its car link', () => {
    expect(db.query(`SELECT ${NOTICE_COLUMNS} FROM share_notifications`).all()).toEqual(
      noticesBefore
    );
    db.run("UPDATE share_notifications SET vehicle_id = NULL WHERE id = 'n1'");
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id, vehicle_id FROM share_notifications').all()).toEqual([
      { id: 'n1', vehicle_id: null },
    ]);
  });

  test('a notification still linked to a car goes with it', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id FROM share_notifications').all()).toEqual([]);
  });

  test('indexes the deletion queue and keeps the notification indexes', () => {
    expect(getIndexNames(db, 'users')).toContain('users_deletion_due_idx');
    expect(getIndexNames(db, 'share_notifications')).toEqual(
      expect.arrayContaining([
        'share_notifications_user_unread_idx',
        'share_notifications_vehicle_idx',
      ])
    );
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
    await db.exec(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
    );
    await db.exec(NOTICE);
    for (const statement of pgStatements('0039_account_deletion_purge')) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  test('lets a notification outlive its car link', async () => {
    await db.exec("UPDATE share_notifications SET vehicle_id = NULL WHERE id = 'n1'");
    await db.exec("DELETE FROM vehicles WHERE id = 'v1'");
    expect((await db.query<Row>('SELECT id, vehicle_id FROM share_notifications')).rows).toEqual([
      { id: 'n1', vehicle_id: null },
    ]);
  });

  test('indexes the deletion queue', async () => {
    const rows = await db.query<Row>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'users' AND indexname = 'users_deletion_due_idx'"
    );
    expect(rows.rows).toEqual([{ indexname: 'users_deletion_due_idx' }]);
  });
});
