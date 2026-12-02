import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  getColumnNames,
  loadMigrations,
} from './migration-helpers';

describe('Migration 0050: server feature settings', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 49);
  });

  afterEach(() => {
    db.close();
  });

  test('adds both settings, empty for an existing server so it keeps following its environment', () => {
    db.run("INSERT OR REPLACE INTO server_settings (id, signup_mode) VALUES (1, 'invite')");
    applyMigration(db, migrations[50]);
    const columns = getColumnNames(db, 'server_settings');
    expect(columns).toContain('community_stats_mode');
    expect(columns).toContain('demo_garage');
    expect(
      db.query('SELECT signup_mode, community_stats_mode, demo_garage FROM server_settings').get()
    ).toEqual({ signup_mode: 'invite', community_stats_mode: null, demo_garage: null });
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0022: server feature settings', () => {
  let db: PGlite;

  beforeEach(() => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  test('adds both nullable columns', async () => {
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    for (const entry of journal.entries.filter((e) => e.idx <= 22)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    const rows = await db.query<{ column_name: string; is_nullable: string; data_type: string }>(
      "SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'server_settings' AND column_name IN ('community_stats_mode', 'demo_garage') ORDER BY column_name"
    );
    expect(rows.rows).toEqual([
      { column_name: 'community_stats_mode', is_nullable: 'YES', data_type: 'text' },
      { column_name: 'demo_garage', is_nullable: 'YES', data_type: 'boolean' },
    ]);
  });
});
