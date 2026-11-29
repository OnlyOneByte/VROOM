import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe("Migration 0031: each account's own time zone", () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 30);
  });

  afterEach(() => {
    db.close();
  });

  test('adds a nullable users.time_zone and keeps existing accounts', () => {
    seedCoreData(db);
    const before = db.query('SELECT id, email FROM users ORDER BY id').all();

    applyMigration(db, migrations[31]);

    expect(getColumnNames(db, 'users')).toContain('time_zone');
    expect(db.query('SELECT id, email FROM users ORDER BY id').all()).toEqual(before);
    expect(db.query('SELECT time_zone FROM users WHERE time_zone IS NOT NULL').all()).toEqual([]);
  });
});
