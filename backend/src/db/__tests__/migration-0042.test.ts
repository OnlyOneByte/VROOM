import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0042: audit events', () => {
  let db: Database;
  let userId: string;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 41);
    seedCoreData(db);
    userId = (db.query('SELECT id FROM users LIMIT 1').get() as { id: string }).id;
    applyMigration(db, migrations[42]);
    db.run(
      "INSERT INTO audit_events (id, occurred_at, actor_user_id, actor_kind, action) VALUES ('a1', 1, ?, 'user', 'invite.revoked')",
      [userId]
    );
  });

  afterEach(() => {
    db.close();
  });

  test('adds the audit table', () => {
    expect(getColumnNames(db, 'audit_events')).toEqual(
      expect.arrayContaining([
        'id',
        'occurred_at',
        'actor_user_id',
        'actor_kind',
        'action',
        'target_type',
        'target_id',
        'details',
      ])
    );
  });

  test('refuses changing or removing a row', () => {
    expect(() => db.run("UPDATE audit_events SET action = 'role.assigned'")).toThrow(/append-only/);
    expect(() => db.run("UPDATE audit_events SET actor_user_id = NULL, details = '{}'")).toThrow(
      /append-only/
    );
    expect(() => db.run('DELETE FROM audit_events')).toThrow(/append-only/);
  });

  test('keeps the row and clears the actor when that account is removed', () => {
    db.run('DELETE FROM users WHERE id = ?', [userId]);
    expect(db.query('SELECT id, actor_user_id AS actor FROM audit_events').all()).toEqual([
      { id: 'a1', actor: null },
    ]);
  });
});
