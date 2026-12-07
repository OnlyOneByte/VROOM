import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const draft = (id: string, clientId: string | null) =>
  `INSERT INTO trip_drafts (id, vehicle_id, user_id, start_odometer, purpose, started_at, client_id) VALUES ('${id}', 'v1', 'u1', 1000, 'business', 1700000000, ${clientId ? `'${clientId}'` : 'NULL'})`;

describe('Migration 0050: trips in progress', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 49);
    seedCoreData(db);
    db.run(
      "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date) VALUES ('t1', 'v1', 'u1', 100, 150, 'business', 1700000000)"
    );
    applyMigration(db, migrations[50]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing trips get no GPS distance or times', () => {
    expect(getColumnNames(db, 'trips')).toEqual(
      expect.arrayContaining(['gps_distance_m', 'started_at', 'ended_at'])
    );
    expect(db.query('SELECT gps_distance_m, started_at, ended_at FROM trips').all()).toEqual([
      { gps_distance_m: null, started_at: null, ended_at: null },
    ]);
  });

  test('a car has one trip in progress, which goes when the car does', () => {
    db.run(draft('d1', null));
    expect(() => db.run(draft('d2', null))).toThrow();
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(db.query('SELECT id FROM trip_drafts').all()).toEqual([]);
  });

  test('a client id is used once per account', () => {
    db.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2', 'u1', 'Kia', 'Rio', 2020)"
    );
    db.run(draft('d1', 'phone-1'));
    expect(() =>
      db.run(
        "INSERT INTO trip_drafts (id, vehicle_id, user_id, start_odometer, purpose, started_at, client_id) VALUES ('d2', 'v2', 'u1', 1, 'business', 1700000000, 'phone-1')"
      )
    ).toThrow();
  });
});
