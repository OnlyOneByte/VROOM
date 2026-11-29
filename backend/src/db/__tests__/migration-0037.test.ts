import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0037: custom roles keep assistant questions', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 36);
    seedCoreData(db);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('m1', 'm1@example.com', 'M1')");
    db.run(
      `INSERT INTO roles (id, scope, name, built_in) VALUES
         ('custom-reader', 'vehicle', 'Bookkeeper', 0),
         ('custom-blind', 'vehicle', 'Washer', 0),
         ('builtin_like', 'vehicle', 'Template', 1)`
    );
    db.run(
      `INSERT INTO role_permissions (role_id, permission) VALUES
         ('custom-reader', 'vehicle.expense.read'),
         ('custom-reader', 'vehicle.expense.write'),
         ('custom-blind', 'vehicle.photo.read'),
         ('builtin_like', 'vehicle.expense.read')`
    );
    db.run(
      `INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES
         ('po-allow', 'm1', 'vehicle', 'v1', 'vehicle.expense.read', 'allow'),
         ('po-allow-2', 'm1', 'vehicle', 'v1', 'vehicle.expense.write', 'allow'),
         ('po-deny', 'u1', 'vehicle', 'v1', 'vehicle.expense.read', 'deny')`
    );
  });

  afterEach(() => {
    db.close();
  });

  test('grants it once to custom roles and allow overrides that reach expenses, nothing else', () => {
    applyMigration(db, migrations[37]);
    applyMigration(db, migrations[37]);

    expect(
      db
        .query("SELECT role_id FROM role_permissions WHERE permission = 'vehicle.assistant.use'")
        .all()
    ).toEqual([{ role_id: 'custom-reader' }]);
    expect(
      db
        .query(
          "SELECT user_id, scope_id, effect FROM permission_overrides WHERE permission = 'vehicle.assistant.use'"
        )
        .all()
    ).toEqual([{ user_id: 'm1', scope_id: 'v1', effect: 'allow' }]);
  });

  test("keeps an owner's existing assistant deny for someone who can see expenses", () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('m2', 'm2@example.com', 'M2')");
    db.run(
      `INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES
         ('po-m2-allow', 'm2', 'vehicle', 'v1', 'vehicle.expense.read', 'allow'),
         ('po-m2-deny', 'm2', 'vehicle', 'v1', 'vehicle.assistant.use', 'deny')`
    );

    applyMigration(db, migrations[37]);
    applyMigration(db, migrations[37]);

    expect(
      db
        .query(
          "SELECT id, effect FROM permission_overrides WHERE user_id = 'm2' AND permission = 'vehicle.assistant.use'"
        )
        .all()
    ).toEqual([{ id: 'po-m2-deny', effect: 'deny' }]);
  });
});
