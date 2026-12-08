import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const checkin = (id: string, clientId: string | null, tripId = 'd1') =>
  `INSERT INTO trip_checkins (id, vehicle_id, user_id, trip_id, recorded_at, lat_e6, lng_e6, loc_precision, kind, client_id) VALUES ('${id}', 'v1', 'u1', '${tripId}', 1700000000, 1, 2, 'exact', 'manual', ${clientId ? `'${clientId}'` : 'NULL'})`;

describe('Migration 0051: trip check-ins', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 50);
    seedCoreData(db);
    applyMigration(db, migrations[51]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing accounts keep check-ins for 90 days', () => {
    expect(getColumnNames(db, 'user_preferences')).toContain('location_retention_days');
    db.run("INSERT INTO user_preferences (user_id) VALUES ('u1')");
    expect(db.query('SELECT location_retention_days FROM user_preferences').all()).toEqual([
      { location_retention_days: 90 },
    ]);
  });

  test('check-ins go when the car does', () => {
    db.run(checkin('c1', null));
    db.run(checkin('c2', null));
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id FROM trip_checkins').all()).toEqual([]);
  });

  test('a client id is used once per trip', () => {
    db.run(checkin('c1', 'phone-1'));
    expect(() => db.run(checkin('c2', 'phone-1'))).toThrow();
    db.run(checkin('c3', 'phone-1', 'd2'));
  });
});
