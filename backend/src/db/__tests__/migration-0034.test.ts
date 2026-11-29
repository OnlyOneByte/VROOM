import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe("Migration 0034: each reminder's own time zone", () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 33);
  });

  afterEach(() => {
    db.close();
  });

  test("adds reminders.time_zone and fills it from the owner's stored zone", () => {
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@example.com', 'B')");
    db.run("UPDATE users SET time_zone = 'Pacific/Auckland' WHERE id = 'u1'");
    for (const [id, userId] of [
      ['r1', 'u1'],
      ['r2', 'u2'],
    ]) {
      db.run(
        `INSERT INTO reminders (id, user_id, name, type, frequency, start_date)
         VALUES (?, ?, 'Rego', 'notification', 'monthly', 1700000000)`,
        [id, userId]
      );
    }

    applyMigration(db, migrations[34]);

    expect(getColumnNames(db, 'reminders')).toContain('time_zone');
    expect(db.query('SELECT id, time_zone FROM reminders ORDER BY id').all()).toEqual([
      { id: 'r1', time_zone: 'Pacific/Auckland' },
      { id: 'r2', time_zone: null },
    ]);
  });
});
