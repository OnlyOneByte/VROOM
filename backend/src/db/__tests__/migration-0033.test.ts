import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const WEEK_SECONDS = 7 * 24 * 60 * 60;

describe('Migration 0033: vehicle share invites expire', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 32);
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'U2')");
    db.run(
      `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email, created_at)
       VALUES ('old-pending', 'v1', 'u1', NULL, 'viewer', 'pending', 'new@example.com', 1600000000),
              ('accepted', 'v1', 'u1', 'u2', 'editor', 'accepted', 'u2@example.com', 1600000000),
              ('declined', 'v1', 'u1', NULL, 'viewer', 'declined', 'gone@example.com', 1600000000)`
    );
  });

  afterEach(() => {
    db.close();
  });

  test('existing pending invites get a full week from the migration, other shares get none', () => {
    const before = Math.floor(Date.now() / 1000);
    applyMigration(db, migrations[33]);
    const after = Math.floor(Date.now() / 1000);

    const rows = db.query('SELECT id, expires_at FROM vehicle_shares ORDER BY id').all() as {
      id: string;
      expires_at: number | null;
    }[];
    const expiry = Object.fromEntries(rows.map((row) => [row.id, row.expires_at]));

    expect(expiry.accepted).toBeNull();
    expect(expiry.declined).toBeNull();
    expect(expiry['old-pending']).toBeGreaterThanOrEqual(before + WEEK_SECONDS);
    expect(expiry['old-pending']).toBeLessThanOrEqual(after + WEEK_SECONDS);
  });
});
