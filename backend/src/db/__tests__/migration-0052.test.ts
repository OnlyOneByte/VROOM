import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const draft = (id: string, vehicleId: string, createdBy: string | null) =>
  `INSERT INTO trip_drafts (id, vehicle_id, user_id, created_by, start_odometer, purpose, started_at, client_id) VALUES ('${id}', '${vehicleId}', 'u1', ${createdBy ? `'${createdBy}'` : 'NULL'}, 10, 'business', 1700000000, 'phone-1')`;

describe('Migration 0052: trip client ids', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 51);
    seedCoreData(db);
    db.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2', 'u1', 'A', 'B', 2020)"
    );
    applyMigration(db, migrations[52]);
  });

  afterEach(() => {
    db.close();
  });

  test('two drivers on one account can use the same client id on different cars', () => {
    db.run(draft('d1', 'v1', null));
    db.run(draft('d2', 'v2', 'someone-else'));
    expect(db.query('SELECT id FROM trip_drafts ORDER BY id').all()).toEqual([
      { id: 'd1' },
      { id: 'd2' },
    ]);
  });

  test('one car still holds one trip in progress', () => {
    db.run(draft('d1', 'v1', null));
    expect(() => db.run(draft('d2', 'v1', 'someone-else'))).toThrow();
  });

  test('saved trips gain an empty client id', () => {
    expect(getColumnNames(db, 'trips')).toContain('client_id');
  });
});
