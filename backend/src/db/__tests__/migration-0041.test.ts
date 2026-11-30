import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0041: the loan and insurance switch on an invitation', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 40);
    seedCoreData(db);
  });

  afterEach(() => {
    db.close();
  });

  test('existing shares start with the switch off, and deleting who set it clears it', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('setter', 's@example.com', 'S')");
    db.run(
      `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email)
       VALUES ('share-old', 'v1', 'u1', 'viewer', 'pending', 'a@example.com')`
    );

    applyMigration(db, migrations[41]);

    expect(getColumnNames(db, 'vehicle_shares')).toContain('financials_shown_by');
    expect(db.query('SELECT financials_shown_by FROM vehicle_shares').all()).toEqual([
      { financials_shown_by: null },
    ]);
    db.run("UPDATE vehicle_shares SET financials_shown_by = 'setter'");
    db.run("DELETE FROM users WHERE id = 'setter'");
    expect(db.query('SELECT financials_shown_by FROM vehicle_shares').all()).toEqual([
      { financials_shown_by: null },
    ]);
  });
});
