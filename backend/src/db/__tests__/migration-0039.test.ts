import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0039: account events', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 38);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the events table and marks existing sessions as not from the installed app', () => {
    seedCoreData(db);
    const userId = (db.query('SELECT id FROM users LIMIT 1').get() as { id: string }).id;
    db.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [
      'h1:existing',
      userId,
      4_102_444_800,
    ]);

    applyMigration(db, migrations[39]);

    expect(db.query('SELECT id, installed_app FROM sessions').all()).toEqual([
      { id: 'h1:existing', installed_app: 0 },
    ]);
    expect(getColumnNames(db, 'account_events')).toEqual(
      expect.arrayContaining([
        'id',
        'user_id',
        'kind',
        'occurred_at',
        'device',
        'network',
        'sign_in_method',
        'count',
      ])
    );
  });

  test('an account’s events go when the account does', () => {
    seedCoreData(db);
    applyMigration(db, migrations[39]);
    const userId = (db.query('SELECT id FROM users LIMIT 1').get() as { id: string }).id;
    db.run('INSERT INTO account_events (id, user_id, kind, occurred_at) VALUES (?, ?, ?, ?)', [
      'e1',
      userId,
      'method_linked',
      1,
    ]);

    db.run('DELETE FROM users WHERE id = ?', [userId]);

    expect(db.query('SELECT count(*) AS n FROM account_events').get()).toEqual({ n: 0 });
  });
});
