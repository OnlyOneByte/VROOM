import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const setupDone = (db: Database) =>
  db.query('SELECT setup_completed_at AS done FROM server_settings WHERE id = 1').get() as {
    done: number | null;
  } | null;

describe('Migration 0044: first-run setup marker', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 43);
  });

  afterEach(() => {
    db.close();
  });

  test('a server that already has accounts is marked as set up', () => {
    seedCoreData(db);
    applyMigration(db, migrations[44]);
    expect(setupDone(db)?.done).toBeGreaterThan(0);
  });

  test('an existing settings row keeps its sign-up mode', () => {
    seedCoreData(db);
    db.run("INSERT INTO server_settings (id, signup_mode) VALUES (1, 'approval')");
    applyMigration(db, migrations[44]);
    expect(db.query('SELECT signup_mode AS mode FROM server_settings WHERE id = 1').get()).toEqual({
      mode: 'approval',
    });
    expect(setupDone(db)?.done).toBeGreaterThan(0);
  });

  test('a new server still needs setup', () => {
    applyMigration(db, migrations[44]);
    expect(setupDone(db)).toBeNull();
  });

  test('a server with only the demo account still needs setup', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('demo-garage', 'd@x.test', 'D')");
    applyMigration(db, migrations[44]);
    expect(setupDone(db)).toBeNull();
  });
});
