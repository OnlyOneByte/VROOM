import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getColumnNames,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0043: sharing notifications', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 42);
    seedCoreData(db);
    applyMigration(db, migrations[43]);
    db.run(
      "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, created_at) VALUES ('n1', 'u1', 'v1', 'invited', 'Camry', 1)"
    );
  });

  afterEach(() => {
    db.close();
  });

  test('adds the table and its unread index, keeping existing data', () => {
    expect(getColumnNames(db, 'share_notifications')).toEqual(
      expect.arrayContaining([
        'id',
        'user_id',
        'vehicle_id',
        'kind',
        'vehicle_name',
        'person_name',
        'level',
        'is_read',
        'created_at',
      ])
    );
    expect(getIndexNames(db, 'share_notifications')).toContain(
      'share_notifications_user_unread_idx'
    );
    expect(countRows(db, 'expenses')).toBe(1);
  });

  test('a new row starts unread', () => {
    expect(
      db.query("SELECT is_read AS read FROM share_notifications WHERE id = 'n1'").get()
    ).toEqual({ read: 0 });
  });

  test('removing the vehicle removes its notifications', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(countRows(db, 'share_notifications')).toBe(0);
  });
});
