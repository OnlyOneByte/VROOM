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

const REMINDER =
  "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES ('r1', 'u1', 'Oil', 'maintenance', 'monthly', 1700000000)";
const REMINDER_NOTICE =
  "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read, created_at) VALUES ('rn1', 'r1', 'u1', 1700000000, FALSE, 1700000000)";
const REMINDER_NOTICE_COLUMNS =
  'id, reminder_id, user_id, due_date, due_odometer, is_read, created_at';

type Row = Record<string, unknown>;

describe('Migration 0067: account deletion purge', () => {
  let db: Database;
  let noticesBefore: Row[];
  let reminderNoticesBefore: Row[];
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
    db.run(REMINDER);
    db.run(REMINDER_NOTICE);
    reminderNoticesBefore = db
      .query(`SELECT ${REMINDER_NOTICE_COLUMNS} FROM reminder_notifications`)
      .all() as Row[];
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

  test('keeps existing reminder notifications and lets one outlive its reminder link', () => {
    expect(db.query(`SELECT ${REMINDER_NOTICE_COLUMNS} FROM reminder_notifications`).all()).toEqual(
      reminderNoticesBefore
    );
    db.run("UPDATE reminder_notifications SET reminder_id = NULL WHERE id = 'rn1'");
    db.run("DELETE FROM reminders WHERE id = 'r1'");
    expect(db.query('SELECT id, reminder_id FROM reminder_notifications').all()).toEqual([
      { id: 'rn1', reminder_id: null },
    ]);
  });

  test('a reminder notification still linked to its reminder goes with it', () => {
    db.run("DELETE FROM reminders WHERE id = 'r1'");
    expect(db.query('SELECT id FROM reminder_notifications').all()).toEqual([]);
  });

  test('a notification still linked to a car goes with it', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id FROM share_notifications').all()).toEqual([]);
  });

  test('indexes the deletion queue and keeps the notification indexes', () => {
    expect(getIndexNames(db, 'users')).toContain('users_deletion_due_idx');
    expect(getIndexNames(db, 'reminder_notifications')).toEqual(
      expect.arrayContaining([
        'rn_user_unread_idx',
        'rn_reminder_user_due_idx',
        'rn_reminder_user_odo_idx',
      ])
    );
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
    await db.exec(REMINDER);
    await db.exec(REMINDER_NOTICE);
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

  test('lets a reminder notification outlive its reminder link', async () => {
    await db.exec("UPDATE reminder_notifications SET reminder_id = NULL WHERE id = 'rn1'");
    await db.exec("DELETE FROM reminders WHERE id = 'r1'");
    expect(
      (await db.query<Row>('SELECT id, reminder_id FROM reminder_notifications')).rows
    ).toEqual([{ id: 'rn1', reminder_id: null }]);
  });

  test('indexes the deletion queue', async () => {
    const rows = await db.query<Row>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'users' AND indexname = 'users_deletion_due_idx'"
    );
    expect(rows.rows).toEqual([{ indexname: 'users_deletion_due_idx' }]);
  });
});
