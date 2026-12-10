import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0046: notifications stop keeping a copy of a name', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 45);
    seedCoreData(db);
    db.run(
      "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_name, created_at) VALUES ('n1', 'u1', 'v1', 'accepted', 'Camry', 'Ana', 1)"
    );
    applyMigration(db, migrations[46]);
  });

  afterEach(() => {
    db.close();
  });

  test('drops the stored name and keeps the row', () => {
    expect(getColumnNames(db, 'share_notifications')).not.toContain('person_name');
    expect(countRows(db, 'share_notifications')).toBe(1);
  });
});
