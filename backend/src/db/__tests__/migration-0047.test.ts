import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import {
  applyMigration,
  applyMigrationsUpTo,
  loadMigrations,
  seedCoreData,
} from './migration-helpers';
import { pgliteScope } from './start-pglite';

const setupDone = (db: Database) =>
  db.query('SELECT setup_completed_at AS done FROM server_settings WHERE id = 1').get() as {
    done: number | null;
  } | null;

describe('Migration 0047: first-run setup marker', () => {
  let db: Database;
  const migrations = loadMigrations();

  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, 46);
  });

  afterEach(() => {
    db.close();
  });

  test('a server that already has accounts is marked as set up', () => {
    seedCoreData(db);
    applyMigration(db, migrations[47]);
    expect(setupDone(db)?.done).toBeGreaterThan(0);
  });

  test('an existing settings row keeps its sign-up mode', () => {
    seedCoreData(db);
    db.run("INSERT INTO server_settings (id, signup_mode) VALUES (1, 'approval')");
    applyMigration(db, migrations[47]);
    expect(db.query('SELECT signup_mode AS mode FROM server_settings WHERE id = 1').get()).toEqual({
      mode: 'approval',
    });
    expect(setupDone(db)?.done).toBeGreaterThan(0);
  });

  test('a new server still needs setup', () => {
    applyMigration(db, migrations[47]);
    expect(setupDone(db)).toBeNull();
  });

  test('a server with only the demo account still needs setup', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('demo-garage', 'd@x.test', 'D')");
    applyMigration(db, migrations[47]);
    expect(setupDone(db)).toBeNull();
  });
});

const PG_DIR = join(import.meta.dir, '../../../drizzle-pg');

function pgStatements(tag: string): string[] {
  return readFileSync(join(PG_DIR, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

async function pgUpTo(db: PGlite, last: number): Promise<string> {
  const journal = JSON.parse(readFileSync(join(PG_DIR, 'meta/_journal.json'), 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  for (const entry of journal.entries.filter((e) => e.idx < last)) {
    for (const statement of pgStatements(entry.tag)) await db.exec(statement);
  }
  return journal.entries.find((e) => e.idx === last)?.tag ?? '';
}

describe('Postgres migration 0019: first-run setup marker', () => {
  const pglites = pgliteScope();
  let db: PGlite;

  beforeEach(async () => {
    db = await pglites.fresh();
  });

  afterEach(() => pglites.closeAll());

  async function setupAfter(seed: string[]): Promise<{ mode: string; done: string | null }[]> {
    const tag = await pgUpTo(db, 19);
    for (const statement of seed) await db.exec(statement);
    for (const statement of pgStatements(tag)) await db.exec(statement);
    return (
      await db.query<{ mode: string; done: string | null }>(
        'SELECT signup_mode AS mode, setup_completed_at::text AS done FROM server_settings'
      )
    ).rows;
  }

  test('a server with accounts and no settings row is marked set up', async () => {
    const rows = await setupAfter([
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@x.test', 'A')",
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.mode).toBe('invite');
    expect(Number(rows[0]?.done)).toBeGreaterThan(0);
  });

  test('an existing settings row keeps its sign-up mode', async () => {
    const rows = await setupAfter([
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@x.test', 'A')",
      "INSERT INTO server_settings (id, signup_mode) VALUES (1, 'approval')",
    ]);
    expect(rows[0]?.mode).toBe('approval');
    expect(Number(rows[0]?.done)).toBeGreaterThan(0);
  });

  test('a new server, or one with only the demo account, still needs setup', async () => {
    expect(
      await setupAfter([
        "INSERT INTO users (id, email, display_name) VALUES ('demo-garage', 'd@x.test', 'D')",
      ])
    ).toEqual([]);
  });
});
