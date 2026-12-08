import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0054: loan interest method', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 53);
    seedCoreData(db);
    db.run(
      "INSERT INTO vehicle_financing (id, vehicle_id, provider, original_amount, term_months, start_date, payment_amount) VALUES ('f1', 'v1', 'Bank', 2000000, 60, 1700000000, 38000)"
    );
    applyMigration(db, migrations[54]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the interest method and first payment date columns', () => {
    const columns = getColumnNames(db, 'vehicle_financing');
    expect(columns).toContain('interest_method');
    expect(columns).toContain('first_payment_date');
  });

  test('existing loans keep the monthly method and no first payment date', () => {
    expect(
      db
        .query('SELECT interest_method, first_payment_date FROM vehicle_financing WHERE id = ?')
        .get('f1')
    ).toEqual({ interest_method: 'monthly', first_payment_date: null });
  });
});
