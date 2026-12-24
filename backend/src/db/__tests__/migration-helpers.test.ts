import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyMigrationsUpTo,
  getTables,
  loadMigrations,
  type MigrationFile,
  openMigratedDatabase,
} from './migration-helpers';

const CLOCK_DEPENDENT_MIGRATIONS = [
  '0018_backfill_role_assignments',
  '0024_signup_modes',
  '0033_share_invite_expiry',
  '0044_monthly_premium_recount',
  '0047_server_setup_done',
];
const STAMPED_ON_A_BLANK_DATABASE = new Set(['roles.created_at', 'roles.updated_at']);

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

function tableRows(db: Database, table: string): unknown[] {
  const cells = (db.prepare(`PRAGMA table_xinfo(${quoteName(table)})`).all() as { name: string }[])
    .map(({ name }) =>
      STAMPED_ON_A_BLANK_DATABASE.has(`${table}.${name}`)
        ? `typeof(${quoteName(name)})`
        : `typeof(${quoteName(name)}) || ':' || hex(${quoteName(name)})`
    )
    .join(', ');
  return db.prepare(`SELECT rowid, ${cells} FROM ${quoteName(table)} ORDER BY rowid`).values();
}

function contents(db: Database) {
  const tables = (
    db
      .prepare(
        "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name <> 'sqlite_schema' ORDER BY name"
      )
      .all() as { name: string }[]
  ).map(({ name }) => name);
  return {
    master: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid').all(),
    schemaVersion: db.prepare('PRAGMA schema_version').get(),
    userVersion: db.prepare('PRAGMA user_version').get(),
    foreignKeys: db.prepare('PRAGMA foreign_keys').get(),
    foreignKeyViolations: db.prepare('PRAGMA foreign_key_check').all(),
    tables: tables.map((name) => ({
      name,
      columns: db.prepare(`PRAGMA table_xinfo(${quoteName(name)})`).all(),
      rows: tableRows(db, name),
    })),
  };
}

const folders: string[] = [];

function migrationsFolder(migrations: Record<string, string>): string {
  const folder = mkdtempSync(join(tmpdir(), 'sqlite-migrations-'));
  folders.push(folder);
  writeMigrations(folder, migrations);
  return folder;
}

function writeMigrations(folder: string, migrations: Record<string, string>): void {
  writeSql(folder, migrations);
  writeJournal(
    folder,
    readdirSync(folder)
      .filter((file) => file.endsWith('.sql'))
      .map((file) => file.replace(/\.sql$/, ''))
      .sort()
  );
}

function writeSql(folder: string, migrations: Record<string, string>): void {
  for (const [tag, sql] of Object.entries(migrations)) {
    writeFileSync(join(folder, `${tag}.sql`), sql);
  }
}

function writeJournal(folder: string, tags: string[]): void {
  mkdirSync(join(folder, 'meta'), { recursive: true });
  const entries = tags.map((tag, idx) => ({
    idx,
    version: '6',
    when: idx,
    tag,
    breakpoints: true,
  }));
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'sqlite', entries })
  );
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('openMigratedDatabase', () => {
  test('holds the database that applying every migration from scratch builds', () => {
    const migrations = loadMigrations();
    expect(migrations.filter((m) => /'now'|random/i.test(m.sql)).map((m) => m.tag)).toEqual(
      CLOCK_DEPENDENT_MIGRATIONS
    );
    const direct = new Database(':memory:');
    direct.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(direct, migrations, migrations.length - 1);
    const opened = openMigratedDatabase();
    const want = contents(direct);
    expect(want.tables.find((table) => table.name === 'roles')?.rows.length).toBeGreaterThan(0);
    expect(contents(opened)).toEqual(want);
    direct.close();
    opened.close();
  });

  test('builds the image once for unchanged migration files and reuses it', () => {
    const folder = migrationsFolder({
      '0000_seed':
        "CREATE TABLE t (v TEXT);--> statement-breakpoint\nINSERT INTO t VALUES ('seed')",
    });
    const builds = spyOn(Database.prototype, 'serialize');
    try {
      const first = openMigratedDatabase(folder);
      const second = openMigratedDatabase(folder);
      expect(builds).toHaveBeenCalledTimes(1);
      for (const db of [first, second]) {
        expect(db.prepare('SELECT v FROM t').values()).toEqual([['seed']]);
        db.close();
      }
      writeMigrations(folder, { '0001_more': "INSERT INTO t VALUES ('more')" });
      const third = openMigratedDatabase(folder);
      expect(builds).toHaveBeenCalledTimes(2);
      expect(third.prepare('SELECT v FROM t ORDER BY rowid').values()).toEqual([
        ['seed'],
        ['more'],
      ]);
      third.close();
    } finally {
      builds.mockRestore();
    }
  });

  test('follows edits to the migration files and new ones', () => {
    const folder = migrationsFolder({ '0000_a': 'CREATE TABLE a (x)' });
    const tablesNow = () => {
      const db = openMigratedDatabase(folder);
      const tables = getTables(db);
      db.close();
      return tables;
    };
    expect(tablesNow()).toEqual(['a']);
    writeMigrations(folder, { '0000_a': 'CREATE TABLE b (x)' });
    expect(tablesNow()).toEqual(['b']);
    writeMigrations(folder, { '0001_c': 'CREATE TABLE c (x)' });
    expect(tablesNow()).toEqual(['b', 'c']);
  });

  test('applies only journaled migrations and rebuilds when only the journal changes', () => {
    const folder = migrationsFolder({ '0000_a': 'CREATE TABLE a (x)' });
    writeSql(folder, { '0001_c': 'CREATE TABLE c (x)' });
    const builds = spyOn(Database.prototype, 'serialize');
    try {
      const tablesNow = () => {
        const db = openMigratedDatabase(folder);
        const tables = getTables(db);
        db.close();
        return tables;
      };
      expect(tablesNow()).toEqual(['a']);
      expect(tablesNow()).toEqual(['a']);
      expect(builds).toHaveBeenCalledTimes(1);
      writeJournal(folder, ['0000_a', '0001_c']);
      expect(tablesNow()).toEqual(['a', 'c']);
      expect(builds).toHaveBeenCalledTimes(2);
    } finally {
      builds.mockRestore();
    }
  });

  test('opens independent databases with foreign keys enforced', () => {
    const first = openMigratedDatabase();
    const second = openMigratedDatabase();
    first.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'u@x.test', 'U')");
    expect(second.prepare("SELECT id FROM users WHERE id = 'u1'").all()).toEqual([]);
    expect(() =>
      second.run(
        "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'missing', 'Kia', 'Rio', 2020)"
      )
    ).toThrow('FOREIGN KEY constraint failed');
    first.close();
    second.close();
  });
});

describe('applyMigrationsUpTo', () => {
  test('runs each migration on the database it is given', () => {
    const counter: MigrationFile = {
      idx: 0,
      tag: '0000_count_temp',
      path: '0000_count_temp.sql',
      sql: "CREATE TABLE result AS SELECT count(*) AS n FROM sqlite_temp_master WHERE name = 'keep'",
    };
    const counted = (prepare: (db: Database) => void) => {
      const db = new Database(':memory:');
      prepare(db);
      applyMigrationsUpTo(db, [counter], 0);
      const rows = db.prepare('SELECT n FROM result').values();
      db.close();
      return rows;
    };
    expect(counted(() => {})).toEqual([[0]]);
    expect(counted((db) => db.run('CREATE TEMP TABLE keep (x)'))).toEqual([[1]]);
  });
});
