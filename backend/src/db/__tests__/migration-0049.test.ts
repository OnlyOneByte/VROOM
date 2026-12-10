import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0049: optional location tags', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 48);
    seedCoreData(db);
    db.run("INSERT INTO user_preferences (user_id) VALUES ('u1')");
  });

  afterEach(() => {
    db.close();
  });

  test('existing rows keep no location and accounts start with location off', () => {
    applyMigration(db, migrations[49]);

    expect(getColumnNames(db, 'expenses')).toEqual(
      expect.arrayContaining(['lat_e6', 'lng_e6', 'loc_precision'])
    );
    expect(getColumnNames(db, 'odometer_entries')).toEqual(
      expect.arrayContaining(['location', 'lat_e6', 'lng_e6', 'loc_precision'])
    );
    expect(getColumnNames(db, 'trips')).toEqual(
      expect.arrayContaining([
        'start_lat_e6',
        'start_lng_e6',
        'end_lat_e6',
        'end_lng_e6',
        'loc_precision',
      ])
    );
    expect(db.query('SELECT lat_e6, lng_e6, loc_precision FROM expenses').all()).toEqual([
      { lat_e6: null, lng_e6: null, loc_precision: null },
    ]);
    expect(
      db
        .query(
          'SELECT location_enabled, location_consented_at, location_precision, location_auto_tag FROM user_preferences'
        )
        .all()
    ).toEqual([
      {
        location_enabled: 0,
        location_consented_at: null,
        location_precision: 'exact',
        location_auto_tag: 0,
      },
    ]);
  });
});
