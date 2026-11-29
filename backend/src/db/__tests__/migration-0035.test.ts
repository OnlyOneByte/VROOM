import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe("Migration 0035: a member's reminder keeps its creator's time zone", () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 34);
  });

  afterEach(() => {
    db.close();
  });

  test("moves only backfilled member reminders to the creator's stored zone", () => {
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('m1', 'm1@example.com', 'M1')");
    db.run("INSERT INTO users (id, email, display_name) VALUES ('m2', 'm2@example.com', 'M2')");
    db.run("UPDATE users SET time_zone = 'Pacific/Auckland' WHERE id = 'u1'");
    db.run("UPDATE users SET time_zone = 'America/Los_Angeles' WHERE id = 'm1'");
    const rows: [string, string | null, string | null][] = [
      ['owner-own', null, 'Pacific/Auckland'],
      ['member-backfilled', 'm1', 'Pacific/Auckland'],
      ['member-own-zone', 'm1', 'Europe/Berlin'],
      ['member-no-zone', 'm2', 'Pacific/Auckland'],
    ];
    for (const [id, createdBy, zone] of rows) {
      db.run(
        `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, created_by, time_zone)
         VALUES (?, 'u1', 'Rego', 'notification', 'monthly', 1700000000, ?, ?)`,
        [id, createdBy, zone]
      );
    }

    applyMigration(db, migrations[35]);

    expect(db.query('SELECT id, time_zone FROM reminders ORDER BY id').all()).toEqual([
      { id: 'member-backfilled', time_zone: 'America/Los_Angeles' },
      { id: 'member-no-zone', time_zone: 'Pacific/Auckland' },
      { id: 'member-own-zone', time_zone: 'Europe/Berlin' },
      { id: 'owner-own', time_zone: 'Pacific/Auckland' },
    ]);
  });
});
