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

describe('Migration 0051: private network list', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 50);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the list, empty for an existing server so it keeps following its environment', () => {
    db.run("INSERT OR REPLACE INTO server_settings (id, signup_mode) VALUES (1, 'invite')");
    applyMigration(db, migrations[51]);
    expect(getColumnNames(db, 'server_settings')).toContain('private_network_allowlist');
    expect(
      db.query('SELECT signup_mode, private_network_allowlist FROM server_settings').get()
    ).toEqual({ signup_mode: 'invite', private_network_allowlist: null });
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0023: private network list', () => {
  let db: PGlite;

  beforeEach(() => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  test('adds a nullable text column', async () => {
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    for (const entry of journal.entries.filter((e) => e.idx <= 23)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    const rows = await db.query<{ column_name: string; is_nullable: string; data_type: string }>(
      "SELECT column_name, is_nullable, data_type FROM information_schema.columns WHERE table_name = 'server_settings' AND column_name = 'private_network_allowlist'"
    );
    expect(rows.rows).toEqual([
      { column_name: 'private_network_allowlist', is_nullable: 'YES', data_type: 'text' },
    ]);
  });
});
