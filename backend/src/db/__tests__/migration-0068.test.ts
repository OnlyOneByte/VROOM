import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  getIndexNames,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const LEAVER =
  "INSERT INTO users (id, email, display_name, deletion_requested_at, deletion_due_at) VALUES ('u2', 'leaver@example.com', 'Leaver', 1700000000, 1700604800)";
const NOTICE = (id: string) =>
  `INSERT INTO deletion_storage_notices (id, recipient_id, leaver_id, photo_count, due_at, is_read, created_at) VALUES ('${id}', 'u1', 'u2', 2, 1700604800, FALSE, 1700000000000)`;

type Row = Record<string, unknown>;

describe('Migration 0068: deletion storage notices', () => {
  let db: Database;
  let usersBefore: Row[];
  const migrations = loadMigrations();
  const position = migrations.findIndex((migration) => migration.idx === 68);

  beforeEach(() => {
    expect(migrations[position]?.tag).toBe('0068_deletion_storage_notices');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, position - 1);
    seedCoreData(db);
    db.run(LEAVER);
    usersBefore = db.query('SELECT * FROM users ORDER BY id').all() as Row[];
    applyMigration(db, migrations[position]);
  });

  afterEach(() => {
    db.close();
  });

  test('adds the table with its indexes and keeps every account as it was', () => {
    expect(getIndexNames(db, 'deletion_storage_notices')).toEqual(
      expect.arrayContaining([
        'deletion_storage_notices_once_idx',
        'deletion_storage_notices_leaver_idx',
      ])
    );
    expect(db.query('SELECT * FROM users ORDER BY id').all()).toEqual(usersBefore);
  });

  test('a recipient gets one notice per leaver and deadline', () => {
    db.run(NOTICE('n1'));
    expect(() => db.run(NOTICE('n2'))).toThrow();
  });

  test('a notice goes with its leaver or its recipient', () => {
    db.run(NOTICE('n1'));
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(countRows(db, 'deletion_storage_notices')).toBe(0);
    db.run(LEAVER);
    db.run(NOTICE('n3'));
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(countRows(db, 'deletion_storage_notices')).toBe(0);
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe('Postgres migration 0040: deletion storage notices', () => {
  const pglites = pgliteScope();
  let db: PGlite;

  beforeEach(async () => {
    db = await pglites.fresh();
    const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string }[];
    };
    expect(journal.entries.find((entry) => entry.idx === 40)?.tag).toBe(
      '0040_deletion_storage_notices'
    );
    for (const entry of journal.entries.filter((e) => e.idx < 40)) {
      for (const statement of pgStatements(entry.tag)) await db.exec(statement);
    }
    await db.exec(
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')"
    );
    await db.exec(LEAVER);
    for (const statement of pgStatements('0040_deletion_storage_notices')) await db.exec(statement);
  });

  afterEach(() => pglites.closeAll());

  const notices = async () =>
    (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM deletion_storage_notices'))
      .rows[0]?.n;

  test('a recipient gets one notice per leaver and deadline', async () => {
    await db.exec(NOTICE('n1'));
    await expect(db.exec(NOTICE('n2'))).rejects.toThrow();
    expect(await notices()).toBe(1);
  });

  test('a notice goes with its leaver or its recipient', async () => {
    await db.exec(NOTICE('n1'));
    await db.exec("DELETE FROM users WHERE id = 'u2'");
    expect(await notices()).toBe(0);
    await db.exec(LEAVER);
    await db.exec(NOTICE('n3'));
    await db.exec("DELETE FROM users WHERE id = 'u1'");
    expect(await notices()).toBe(0);
  });
});
