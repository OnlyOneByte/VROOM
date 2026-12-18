import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const offer = (id: string, status = 'pending') =>
  `INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at) VALUES ('${id}', 'v1', 'Camry', 'u1', 'u2', '${status}', 1900000000)`;

describe('Migration 0061: vehicle transfers', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 60);
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'Sam')");
    applyMigration(db, migrations[61]);
  });

  afterEach(() => {
    db.close();
  });

  test('a new offer gets the default hand-over choices', () => {
    db.run(offer('t1'));
    expect(
      db
        .query(
          "SELECT old_owner_stays, copy_roles, reminders, copy_insurance_costs, copy_photos FROM vehicle_transfers WHERE id = 't1'"
        )
        .get()
    ).toEqual({
      old_owner_stays: 0,
      copy_roles: 1,
      reminders: 'copy',
      copy_insurance_costs: 0,
      copy_photos: 0,
    });
  });

  test('a car has at most one open offer', () => {
    db.run(offer('t1'));
    expect(() => db.run(offer('t2'))).toThrow();
    db.run(offer('t3', 'declined'));
    expect(db.query('SELECT count(*) AS n FROM vehicle_transfers').get()).toEqual({ n: 2 });
  });

  test('the record outlives the car and both people', () => {
    db.run(offer('t1', 'accepted'));
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(
      db.query('SELECT vehicle_id, to_user_id, vehicle_name FROM vehicle_transfers').get()
    ).toEqual({ vehicle_id: null, to_user_id: null, vehicle_name: 'Camry' });
  });
});
