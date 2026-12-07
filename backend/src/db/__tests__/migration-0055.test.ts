import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0055: who set the community collector address', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 54);
    seedCoreData(db);
    db.run(
      "INSERT INTO server_settings (id, community_collector_url) VALUES (1, 'https://stats.example.org')"
    );
    db.run(
      "INSERT INTO community_collector (id, url, private_key, key_id) VALUES (1, 'https://stats.example.org', 'k', 'id')"
    );
    applyMigration(db, migrations[55]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing rows keep their address with nobody recorded and no failed registrations', () => {
    expect(
      db
        .query('SELECT community_collector_url, community_collector_url_by FROM server_settings')
        .get()
    ).toEqual({
      community_collector_url: 'https://stats.example.org',
      community_collector_url_by: null,
    });
    expect(
      db
        .query(
          'SELECT added_by, register_failures, queued_at, last_attempt_at FROM community_collector'
        )
        .get()
    ).toEqual({ added_by: null, register_failures: 0, queued_at: null, last_attempt_at: null });
  });

  test('deleting the person who set the address clears it instead of blocking the delete', () => {
    db.run("UPDATE server_settings SET community_collector_url_by = 'u1'");
    db.run("UPDATE community_collector SET added_by = 'u1'");
    db.run("DELETE FROM expenses WHERE user_id = 'u1'");
    db.run("DELETE FROM vehicles WHERE user_id = 'u1'");
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(db.query('SELECT community_collector_url_by FROM server_settings').get()).toEqual({
      community_collector_url_by: null,
    });
    expect(db.query('SELECT added_by FROM community_collector').get()).toEqual({ added_by: null });
  });
});
