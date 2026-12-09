import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const reading = (id: string, clientId: string | null) =>
  `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, client_id) VALUES ('${id}', 'v1', 'u1', 100, 1700000000, ${clientId ? `'${clientId}'` : 'NULL'})`;

describe('Migration 0057: odometer client ids', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 56);
    seedCoreData(db);
    db.run(
      "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES ('old', 'v1', 'u1', 50, 1690000000)"
    );
    applyMigration(db, migrations[57]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing readings are kept, with no client id', () => {
    expect(getColumnNames(db, 'odometer_entries')).toContain('client_id');
    expect(db.query("SELECT client_id FROM odometer_entries WHERE id = 'old'").get()).toEqual({
      client_id: null,
    });
  });

  test('one account can use a client id once', () => {
    db.run(reading('r1', 'phone-1'));
    expect(() => db.run(reading('r2', 'phone-1'))).toThrow();
  });

  test('readings without a client id never clash', () => {
    db.run(reading('r1', null));
    db.run(reading('r2', null));
    expect(db.query('SELECT count(*) AS n FROM odometer_entries').get()).toEqual({ n: 3 });
  });
});
