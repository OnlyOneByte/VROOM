import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0064: photo hand-overs', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 63);
    seedCoreData(db);
    db.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials) VALUES ('pv1', 'u1', 'storage', 'test', 'Test', 'unused')"
    );
    db.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('ph1', 'u1', 'vehicle', 'v1', 'a.jpg', 'image/jpeg', 10)"
    );
    db.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('r1', 'ph1', 'pv1', 'o1', 'active')"
    );
    db.run(
      "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, status, expires_at) VALUES ('t1', 'v1', 'Camry', 'u1', 'accepted', 1900000000)"
    );
    applyMigration(db, migrations[64]);
  });

  afterEach(() => {
    db.close();
  });

  test('a hand-over goes away with its stored copy or its transfer', () => {
    db.run("INSERT INTO photo_hand_overs (ref_id, transfer_id) VALUES ('r1', 't1')");
    db.run("DELETE FROM photo_refs WHERE id = 'r1'");
    expect(db.query('SELECT count(*) AS n FROM photo_hand_overs').get()).toEqual({ n: 0 });
    db.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('r2', 'ph1', 'pv1', 'o2', 'active')"
    );
    db.run("INSERT INTO photo_hand_overs (ref_id, transfer_id) VALUES ('r2', 't1')");
    db.run("DELETE FROM vehicle_transfers WHERE id = 't1'");
    expect(db.query('SELECT count(*) AS n FROM photo_hand_overs').get()).toEqual({ n: 0 });
  });

  test('a stored copy is handed over at most once', () => {
    db.run("INSERT INTO photo_hand_overs (ref_id, transfer_id) VALUES ('r1', 't1')");
    expect(() =>
      db.run("INSERT INTO photo_hand_overs (ref_id, transfer_id) VALUES ('r1', 't1')")
    ).toThrow();
  });
});
