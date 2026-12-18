import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0059: the server AI provider and its usage counts', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 58);
    seedCoreData(db);
    db.run("INSERT INTO server_settings (id, signup_mode) VALUES (1, 'open')");
    db.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials) VALUES ('p1', 'u1', 'llm', 'openai-compatible', 'AI', 'x')"
    );
    applyMigration(db, migrations[59]);
  });

  afterEach(() => {
    db.close();
  });

  test('an existing server offers no AI provider and keeps the default cap', () => {
    expect(
      db
        .query(
          'SELECT ai_llm_provider_id, ai_vision_provider_id, ai_monthly_cap FROM server_settings'
        )
        .get()
    ).toEqual({ ai_llm_provider_id: null, ai_vision_provider_id: null, ai_monthly_cap: null });
  });

  test('removing the offered provider clears it instead of blocking the delete', () => {
    db.run("UPDATE server_settings SET ai_llm_provider_id = 'p1', ai_vision_provider_id = 'p1'");
    db.run("DELETE FROM user_providers WHERE id = 'p1'");
    expect(
      db.query('SELECT ai_llm_provider_id, ai_vision_provider_id FROM server_settings').get()
    ).toEqual({ ai_llm_provider_id: null, ai_vision_provider_id: null });
  });

  test('usage is one row per account and month, and goes with the account', () => {
    db.run("INSERT INTO server_ai_usage (user_id, month, requests) VALUES ('u1', '2026-12', 3)");
    expect(() =>
      db.run("INSERT INTO server_ai_usage (user_id, month, requests) VALUES ('u1', '2026-12', 1)")
    ).toThrow();
    db.run("DELETE FROM user_providers WHERE user_id = 'u1'");
    db.run("DELETE FROM expenses WHERE user_id = 'u1'");
    db.run("DELETE FROM vehicles WHERE user_id = 'u1'");
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(db.query('SELECT COUNT(*) AS n FROM server_ai_usage').get()).toEqual({ n: 0 });
  });
});
