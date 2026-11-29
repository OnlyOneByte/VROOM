import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0032: one notification per reminder, due point and recipient', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 31);
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'U2')");
    db.run(
      `INSERT INTO reminders (id, user_id, name, type, frequency, start_date)
       VALUES ('r1', 'u1', 'Oil', 'notification', 'monthly', 1717300000)`
    );
    db.run(
      "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date) VALUES ('n1', 'r1', 'u1', 1717300000)"
    );
  });

  afterEach(() => {
    db.close();
  });

  test('keeps existing rows and lets each recipient hold one row per due point', () => {
    applyMigration(db, migrations[32]);

    const names = getIndexNames(db, 'reminder_notifications');
    expect(names).toContain('rn_reminder_user_due_idx');
    expect(names).toContain('rn_reminder_user_odo_idx');
    expect(names).not.toContain('rn_reminder_due_idx');
    expect(db.query('SELECT id FROM reminder_notifications').all()).toEqual([{ id: 'n1' }]);

    const add = (id: string, user: string) =>
      db.run(
        `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date) VALUES ('${id}', 'r1', '${user}', 1717300000)`
      );
    add('n2', 'u2');
    expect(() => add('n3', 'u2')).toThrow();
    db.run(
      "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_odometer) VALUES ('m1', 'r1', 'u1', 5000), ('m2', 'r1', 'u2', 5000)"
    );
    expect(() =>
      db.run(
        "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_odometer) VALUES ('m3', 'r1', 'u2', 5000)"
      )
    ).toThrow();
  });
});
