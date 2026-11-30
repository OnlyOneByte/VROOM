import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0040: account events remember their session', () => {
  let db: Database;
  let userId: string;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 39);
    seedCoreData(db);
    userId = (db.query('SELECT id FROM users LIMIT 1').get() as { id: string }).id;
    db.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [
      'h1:live',
      userId,
      4_102_444_800,
    ]);
    db.run('INSERT INTO account_events (id, user_id, kind, occurred_at) VALUES (?, ?, ?, ?)', [
      'old',
      userId,
      'method_linked',
      1,
    ]);
    applyMigration(db, migrations[40]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing events keep their rows with no session', () => {
    expect(db.query('SELECT id, session_id FROM account_events').all()).toEqual([
      { id: 'old', session_id: null },
    ]);
  });

  test('an event can name a session that no longer exists', () => {
    db.run(
      'INSERT INTO account_events (id, user_id, kind, occurred_at, session_id) VALUES (?, ?, ?, ?, ?)',
      ['new', userId, 'session_ended', 2, 'h1:already-gone']
    );
    expect(db.query("SELECT session_id FROM account_events WHERE id = 'new'").get()).toEqual({
      session_id: 'h1:already-gone',
    });
  });
});
