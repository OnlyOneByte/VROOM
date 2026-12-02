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
  (db.query(`EXPLAIN QUERY PLAN ${query}`).all('x') as { detail: string }[])
    .map((row) => row.detail)
    .join('; ');

const BY_ACTION =
  'SELECT id FROM audit_events WHERE action = ? ORDER BY occurred_at DESC, id DESC LIMIT 51';
const BY_ACTOR =
  'SELECT id FROM audit_events WHERE actor_user_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 51';

describe('Migration 0049: audit log filter indexes', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 48);
  });

  afterEach(() => {
    db.close();
  });

  test('a filter by action reads its rows in order from an index', () => {
    expect(plan(db, BY_ACTION)).not.toContain('audit_events_action_idx');
    applyMigration(db, migrations[49]);
    expect(getIndexNames(db, 'audit_events')).toContain('audit_events_action_idx');
    expect(plan(db, BY_ACTION)).toMatch(/USING (COVERING )?INDEX audit_events_action_idx/);
    expect(plan(db, BY_ACTION)).not.toContain('TEMP B-TREE');
  });

  test('a filter by who acted reads its rows in order from an index', () => {
    applyMigration(db, migrations[49]);
    expect(getIndexNames(db, 'audit_events')).toContain('audit_events_actor_idx');
    expect(plan(db, BY_ACTOR)).toMatch(/USING (COVERING )?INDEX audit_events_actor_idx/);
    expect(plan(db, BY_ACTOR)).not.toContain('TEMP B-TREE');
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0021: audit log filter indexes', () => {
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
    for (const entry of journal.entries.filter((e) => e.idx <= 21)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    const rows = await db.query<{ name: string }>(
      "SELECT indexname AS name FROM pg_indexes WHERE indexname IN ('audit_events_action_idx', 'audit_events_actor_idx') ORDER BY indexname"
    );
    expect(rows.rows.map((row) => row.name)).toEqual([
      'audit_events_action_idx',
      'audit_events_actor_idx',
    ]);

    await db.exec('SET enable_seqscan = off; SET enable_bitmapscan = off');
    for (const [column, index] of [
      ['action', 'audit_events_action_idx'],
      ['actor_user_id', 'audit_events_actor_idx'],
    ]) {
      const plan = await db.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT * FROM audit_events WHERE ${column} = 'x' ORDER BY occurred_at DESC, id DESC LIMIT 51`
      );
      const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
      expect(text).toContain(index);
      expect(text).not.toContain('Sort');
    }
  });
});
