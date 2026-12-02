import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  getIndexNames,
  loadMigrations,
} from './migration-helpers';

const plan = (db: Database, query: string) =>
  (db.query(`EXPLAIN QUERY PLAN ${query}`).all('car', 'accepted') as { detail: string }[])
    .map((row) => row.detail)
    .join('; ');

describe('Migration 0048: share lookup indexes', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 47);
  });

  afterEach(() => {
    db.close();
  });

  test('a share lookup by car and status uses an index instead of scanning', () => {
    const query = 'SELECT shared_with_id FROM vehicle_shares WHERE vehicle_id = ? AND status = ?';
    expect(plan(db, query)).toContain('SCAN vehicle_shares');
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'vehicle_shares')).toContain('vehicle_shares_vehicle_status_idx');
    expect(plan(db, query)).toContain('USING INDEX vehicle_shares_vehicle_status_idx');
  });

  test('share notifications for a car are found through an index', () => {
    applyMigration(db, migrations[48]);
    expect(getIndexNames(db, 'share_notifications')).toContain('share_notifications_vehicle_idx');
    const found = db
      .query('EXPLAIN QUERY PLAN SELECT id FROM share_notifications WHERE vehicle_id = ?')
      .all('car') as { detail: string }[];
    expect(found.map((row) => row.detail).join('; ')).toContain(
      'USING INDEX share_notifications_vehicle_idx'
    );
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0020: share lookup indexes', () => {
  let db: PGlite;

  beforeEach(() => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  test('creates both indexes', async () => {
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    for (const entry of journal.entries.filter((e) => e.idx <= 20)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    const rows = await db.query<{ name: string }>(
      "SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('vehicle_shares_vehicle_status_idx', 'share_notifications_vehicle_idx') ORDER BY indexname"
    );
    expect(rows.rows.map((row) => row.name)).toEqual([
      'share_notifications_vehicle_idx',
      'vehicle_shares_vehicle_status_idx',
    ]);
  });
});
