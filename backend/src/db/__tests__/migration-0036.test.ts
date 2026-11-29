import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0035: session details', () => {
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

  test('adds nullable detail columns and keeps existing sessions signed in', () => {
    seedCoreData(db);
    const userId = (db.query('SELECT id FROM users LIMIT 1').get() as { id: string }).id;
    db.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [
      'h1:existing',
      userId,
      4_102_444_800,
    ]);

    applyMigration(db, migrations[35]);

    expect(getColumnNames(db, 'sessions')).toEqual(
      expect.arrayContaining(['created_at', 'last_seen_at', 'device', 'network', 'sign_in_method'])
    );
    expect(db.query('SELECT id, user_id, expires_at, device, network FROM sessions').all()).toEqual(
      [
        {
          id: 'h1:existing',
          user_id: userId,
          expires_at: 4_102_444_800,
          device: null,
          network: null,
        },
      ]
    );
  });
});
