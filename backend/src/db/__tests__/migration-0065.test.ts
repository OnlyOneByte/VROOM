import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0065: user language', () => {
  let db: Database;
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 65);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0065_user_language');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run("INSERT INTO user_preferences (user_id, currency_unit) VALUES ('u1', 'EUR')");
    applyMigration(db, migrations[position]);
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
