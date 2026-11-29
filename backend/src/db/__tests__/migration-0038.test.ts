import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0038: assistant questions wait for the owner', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 36);
    seedCoreData(db);
    db.run(
      `INSERT INTO users (id, email, display_name) VALUES
         ('m1', 'm1@example.com', 'M1'),
         ('m2', 'm2@example.com', 'M2'),
         ('m3', 'm3@example.com', 'M3'),
         ('m4', 'm4@example.com', 'M4')`
    );
    db.run(
      `INSERT INTO roles (id, scope, name, built_in) VALUES
         ('custom-reader', 'vehicle', 'Bookkeeper', 0),
         ('builtin_like', 'vehicle', 'Template', 1)`
    );
    db.run(
      `INSERT INTO role_permissions (role_id, permission) VALUES
         ('custom-reader', 'vehicle.expense.read'),
         ('builtin_like', 'vehicle.assistant.use')`
    );
    db.run(
      `INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES
         ('po-allow', 'm1', 'vehicle', 'v1', 'vehicle.expense.read', 'allow')`
    );
    applyMigration(db, migrations[37]);
    db.run(
      `INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES
         ('po-m2-deny', 'm2', 'vehicle', 'v1', 'vehicle.assistant.use', 'deny'),
         ('po-m3-allow', 'm3', 'vehicle', 'v1', 'vehicle.assistant.use', 'allow'),
         ('assistx', 'm4', 'vehicle', 'v1', 'vehicle.assistant.use', 'allow')`
    );
  });

  afterEach(() => {
    db.close();
  });

  const assistantRoles = () =>
    db
      .query(
        "SELECT role_id FROM role_permissions WHERE permission = 'vehicle.assistant.use' ORDER BY role_id"
      )
      .all();
  const assistantOverrides = () =>
    db
      .query(
        "SELECT id, user_id, effect FROM permission_overrides WHERE permission = 'vehicle.assistant.use' ORDER BY id"
      )
      .all();

  test('starts from what 0037 granted', () => {
    expect(assistantRoles()).toEqual([{ role_id: 'builtin_like' }, { role_id: 'custom-reader' }]);
    expect(assistantOverrides()).toContainEqual({
      id: 'assist_po-allow',
      user_id: 'm1',
      effect: 'allow',
    });
  });

  test("removes it from custom roles and 0037's allows, and keeps every owner-set row", () => {
    applyMigration(db, migrations[38]);
    applyMigration(db, migrations[38]);

    expect(assistantRoles()).toEqual([{ role_id: 'builtin_like' }]);
    expect(assistantOverrides()).toEqual([
      { id: 'assistx', user_id: 'm4', effect: 'allow' },
      { id: 'po-m2-deny', user_id: 'm2', effect: 'deny' },
      { id: 'po-m3-allow', user_id: 'm3', effect: 'allow' },
    ]);
    expect(
      db.query("SELECT permission FROM role_permissions WHERE role_id = 'custom-reader'").all()
    ).toEqual([{ permission: 'vehicle.expense.read' }]);
    expect(db.query("SELECT id FROM permission_overrides WHERE id = 'po-allow'").all()).toEqual([
      { id: 'po-allow' },
    ]);
  });
});
