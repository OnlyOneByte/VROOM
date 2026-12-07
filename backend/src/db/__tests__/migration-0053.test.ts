import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0053: auto check-in settings', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 52);
    seedCoreData(db);
    db.run("INSERT INTO user_preferences (user_id) VALUES ('u1')");
  });

  afterEach(() => {
    db.close();
  });

  test('existing accounts get the default cadence with the screen allowed to sleep', () => {
    applyMigration(db, migrations[53]);

    const [row] = db.query('SELECT checkin_settings FROM user_preferences').all() as {
      checkin_settings: string;
    }[];
    expect(JSON.parse(row?.checkin_settings ?? 'null')).toEqual({
      intervalMin: 5,
      distanceM: 1000,
      wakeLock: false,
    });
  });
});
