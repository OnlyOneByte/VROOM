import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

describe('Migration 0066: account deletion', () => {
  let db: Database;
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 66);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0066_account_deletion');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('existing accounts have no deletion pending and existing expenses keep their author', () => {
    expect(getColumnNames(db, 'users')).toContain('deletion_requested_at');
    expect(getColumnNames(db, 'expenses')).toContain('created_by_former_member');
    expect(db.query("SELECT deletion_requested_at FROM users WHERE id = 'u1'").get()).toEqual({
      deletion_requested_at: null,
    });
    expect(
      db
        .query("SELECT expense_amount, created_by_former_member FROM expenses WHERE id = 'e1'")
        .get()
    ).toEqual({ expense_amount: 4550, created_by_former_member: 0 });
  });

  test('due deletions are found through the partial index', () => {
    expect(getIndexNames(db, 'users')).toContain('users_deletion_due_idx');
    db.run("UPDATE users SET deletion_requested_at = 1700000000 WHERE id = 'u1'");
    const plan = db
      .query(
        'EXPLAIN QUERY PLAN SELECT id FROM users WHERE deletion_requested_at IS NOT NULL AND deletion_requested_at <= 1800000000 ORDER BY deletion_requested_at, id LIMIT 100'
      )
      .all() as { detail: string }[];
    expect(plan.map((row) => row.detail).join(' ')).toContain('users_deletion_due_idx');
  });
});
