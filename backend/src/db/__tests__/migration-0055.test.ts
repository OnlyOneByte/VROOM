import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getColumnNames,
  getTables,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0055: community collector', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 54);
    seedCoreData(db);
    db.run("INSERT INTO server_settings (id, community_stats_mode) VALUES (1, 'local')");
    applyMigration(db, migrations[55]);
  });

  afterEach(() => {
    db.close();
  });

  test('server settings keep their row and gain the collector switch and address, both unset', () => {
    expect(getColumnNames(db, 'server_settings')).toEqual(
      expect.arrayContaining(['community_collector_enabled', 'community_collector_url'])
    );
    expect(
      db
        .query(
          'SELECT community_stats_mode, community_collector_enabled, community_collector_url FROM server_settings'
        )
        .all()
    ).toEqual([
      {
        community_stats_mode: 'local',
        community_collector_enabled: null,
        community_collector_url: null,
      },
    ]);
  });

  test('the collector state table starts empty and its counter defaults to zero', () => {
    expect(getTables(db)).toContain('community_collector');
    expect(countRows(db, 'community_collector')).toBe(0);
    db.run(
      "INSERT INTO community_collector (id, url, private_key, key_id) VALUES (1, 'https://stats.example.org', 'k', 'id')"
    );
    expect(db.query('SELECT last_created FROM community_collector').get()).toEqual({
      last_created: 0,
    });
  });

  test('seeded data survives', () => {
    expect(countRows(db, 'vehicles')).toBeGreaterThan(0);
  });
});
