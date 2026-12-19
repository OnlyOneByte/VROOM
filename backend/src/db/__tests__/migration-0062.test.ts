import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0062: user language', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 61);
    seedCoreData(db);
    db.run("INSERT INTO user_preferences (user_id, currency_unit) VALUES ('u1', 'EUR')");
    applyMigration(db, migrations[62]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing preferences are kept and follow the browser', () => {
    expect(getColumnNames(db, 'user_preferences')).toContain('language');
    expect(
      db.query("SELECT currency_unit, language FROM user_preferences WHERE user_id = 'u1'").get()
    ).toEqual({ currency_unit: 'EUR', language: null });
  });

  test('a language can be saved', () => {
    db.run("UPDATE user_preferences SET language = 'es' WHERE user_id = 'u1'");
    expect(db.query("SELECT language FROM user_preferences WHERE user_id = 'u1'").get()).toEqual({
      language: 'es',
    });
  });
});
