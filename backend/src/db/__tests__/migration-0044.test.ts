import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0044: the other person on a sharing notification', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 43);
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'Ana')");
    db.run(
      "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, created_at) VALUES ('n1', 'u1', 'v1', 'accepted', 'Camry', 1)"
    );
    applyMigration(db, migrations[44]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds person_id and keeps existing rows', () => {
    expect(getColumnNames(db, 'share_notifications')).toContain('person_id');
    expect(
      db.query("SELECT person_id AS p FROM share_notifications WHERE id = 'n1'").get()
    ).toEqual({
      p: null,
    });
  });

  test('deleting that person clears the reference and keeps the row', () => {
    db.run("UPDATE share_notifications SET person_id = 'u2' WHERE id = 'n1'");
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(db.query('SELECT id, person_id AS p FROM share_notifications').all()).toEqual([
      { id: 'n1', p: null },
    ]);
  });
});
