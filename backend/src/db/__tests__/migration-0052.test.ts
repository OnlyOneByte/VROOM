import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getColumnNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';

const ARCHIVE_COLUMNS = ['archived_at', 'sold_at', 'sale_price', 'archive_note'];

describe('Migration 0052: vehicle archive', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 51);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the archive columns, empty for existing cars', () => {
    seedCoreData(db);
    const before = countRows(db, 'vehicles');
    applyMigration(db, migrations[52]);
    expect(getColumnNames(db, 'vehicles')).toEqual(expect.arrayContaining(ARCHIVE_COLUMNS));
    expect(countRows(db, 'vehicles')).toBe(before);
    expect(
      db.query('SELECT count(*) AS n FROM vehicles WHERE archived_at IS NOT NULL').get()
    ).toEqual({ n: 0 });
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0024: vehicle archive', () => {
  let db: PGlite;

  beforeEach(() => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  test('adds four nullable columns', async () => {
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    for (const entry of journal.entries.filter((e) => e.idx <= 24)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    const rows = await db.query<{ column_name: string; is_nullable: string }>(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'vehicles' AND column_name IN ('archived_at', 'sold_at', 'sale_price', 'archive_note') ORDER BY column_name"
    );
    expect(rows.rows).toEqual(
      [...ARCHIVE_COLUMNS].sort().map((column_name) => ({ column_name, is_nullable: 'YES' }))
    );
  });
});
