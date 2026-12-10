import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const reminder = (id: string, clientId: string | null) =>
  `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, client_id) VALUES ('${id}', 'u1', 'Oil', 'notification', 'monthly', 1700000000, ${clientId ? `'${clientId}'` : 'NULL'})`;

describe('Migration 0058: reminder client ids', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 57);
    seedCoreData(db);
    db.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES ('old', 'u1', 'Tyres', 'notification', 'monthly', 1690000000)"
    );
    applyMigration(db, migrations[58]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing reminders are kept, with no client id', () => {
    expect(getColumnNames(db, 'reminders')).toContain('client_id');
    expect(db.query("SELECT client_id FROM reminders WHERE id = 'old'").get()).toEqual({
      client_id: null,
    });
  });

  test('one account can use a client id once', () => {
    db.run(reminder('r1', 'phone-1'));
    expect(() => db.run(reminder('r2', 'phone-1'))).toThrow();
  });

  test('reminders without a client id never clash', () => {
    db.run(reminder('r1', null));
    db.run(reminder('r2', null));
    expect(db.query('SELECT count(*) AS n FROM reminders').get()).toEqual({ n: 3 });
  });
});
