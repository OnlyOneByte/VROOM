import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  getTables,
  loadMigrations,
  type MigrationFile,
} from './migration-helpers';

const migrations = loadMigrations();
const last = migrations.length - 1;

const clockSecond = (db: Database) =>
  (db.prepare("SELECT CAST(strftime('%s', 'now') AS INTEGER) AS s").get() as { s: number }).s;

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

function tableRows(db: Database, table: string, withoutRowid: boolean): unknown[] {
  const columns = (
    db.prepare(`PRAGMA table_xinfo(${quoteName(table)})`).all() as { name: string }[]
  ).map((column) => quoteName(column.name));
  const listed = withoutRowid ? columns : ['rowid', ...columns];
  const cells = listed.map((column) => `typeof(${column}) || ':' || quote(${column})`).join(', ');
  return db
    .prepare(`SELECT ${cells} FROM ${quoteName(table)} ORDER BY ${withoutRowid ? cells : 'rowid'}`)
    .values();
}

function shape(db: Database) {
  const tables = db
    .prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name <> 'sqlite_schema' ORDER BY name"
    )
    .all() as { name: string; wr: number }[];
  return {
    master: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY 1, 2').all(),
    temp: db.prepare('SELECT type, name, sql FROM sqlite_temp_master ORDER BY 1, 2').all(),
    tables: tables.map((table) => ({
      name: table.name,
      columns: db.prepare(`PRAGMA table_xinfo(${quoteName(table.name)})`).all(),
      rows: tableRows(db, table.name, table.wr === 1),
    })),
    foreignKeyViolations: db.prepare('PRAGMA foreign_key_check').all(),
    userVersion: db.prepare('PRAGMA user_version').get(),
  };
}

function openWith(foreignKeys: boolean): Database {
  const db = new Database(':memory:');
  db.run(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
  return db;
}

function inOneSecond<T>(build: () => T): T {
  for (;;) {
    const probe = new Database(':memory:');
    const before = clockSecond(probe);
    const built = build();
    const after = clockSecond(probe);
    probe.close();
    if (before === after) return built;
  }
}

function directAndCopied(upTo: number, foreignKeys: boolean) {
  return inOneSecond(() => {
    const direct = openWith(foreignKeys);
    for (const migration of migrations.slice(0, upTo + 1)) applyMigration(direct, migration);
    const copied = openWith(foreignKeys);
    applyMigrationsUpTo(copied, migrations, upTo);
    const shapes = { direct: shape(direct), copied: shape(copied) };
    direct.close();
    copied.close();
    return shapes;
  });
}

describe('applyMigrationsUpTo', () => {
  for (const foreignKeys of [true, false]) {
    test(`builds the same database as applying each migration, at every migration, foreign keys ${foreignKeys ? 'on' : 'off'}`, () => {
      for (let upTo = 0; upTo <= last; upTo++) {
        const { direct, copied } = directAndCopied(upTo, foreignKeys);
        expect({ upTo, ...copied }).toEqual({ upTo, ...direct });
      }
    });
  }

  test('a reused build still matches a direct one', () => {
    const { direct, copied } = inOneSecond(() => {
      applyMigrationsUpTo(openWith(true), migrations, last);
      return directAndCopied(last, true);
    });
    expect(direct.tables.find((table) => table.name === 'roles')?.rows.length).toBeGreaterThan(0);
    expect(copied).toEqual(direct);
  });

  test('reuses one build for calls in the same clock second', () => {
    const random: MigrationFile = {
      idx: 0,
      tag: '0000_random',
      path: '0000_random.sql',
      sql: 'CREATE TABLE r (v);--> statement-breakpoint\nINSERT INTO r VALUES (hex(randomblob(8)))',
    };
    const values = inOneSecond(() =>
      [openWith(true), openWith(true)].map((db) => {
        applyMigrationsUpTo(db, [random], 0);
        return db.prepare('SELECT v FROM r').values();
      })
    );
    expect(values[1]).toEqual(values[0]);
  });

  test('stamps the migrations with the time of the call', async () => {
    applyMigrationsUpTo(openWith(true), migrations, last);
    const probe = new Database(':memory:');
    const built = clockSecond(probe);
    while (clockSecond(probe) === built) await Bun.sleep(20);
    const db = openWith(true);
    const before = clockSecond(probe);
    applyMigrationsUpTo(db, migrations, last);
    const after = clockSecond(probe);
    const stamped = db.prepare('SELECT min(created_at) AS first FROM roles').get() as {
      first: number;
    };
    expect(stamped.first).toBeGreaterThanOrEqual(before);
    expect(stamped.first).toBeLessThanOrEqual(after);
    probe.close();
    db.close();
  });

  test('applies every migration on top of a database that already has tables', () => {
    const db = openWith(true);
    db.run('CREATE TABLE keep (x)');
    db.run('INSERT INTO keep VALUES (1)');
    applyMigrationsUpTo(db, migrations, last);
    const direct = openWith(true);
    applyMigrationsUpTo(direct, migrations, last);
    expect(getTables(db)).toEqual([...getTables(direct), 'keep'].sort());
    expect(db.prepare('SELECT x FROM keep').values()).toEqual([[1]]);
  });

  test('a failing migration reports its name and keeps the ones before it', () => {
    const broken: MigrationFile = {
      idx: 9999,
      tag: '9999_broken',
      path: '9999_broken.sql',
      sql: 'CREATE TABLE half (x);--> statement-breakpoint\nNOT SQL',
    };
    const db = openWith(true);
    expect(() => applyMigrationsUpTo(db, [...migrations.slice(0, 3), broken], 3)).toThrow(
      'Migration 9999_broken failed'
    );
    const direct = openWith(true);
    applyMigrationsUpTo(direct, migrations, 2);
    expect(getTables(db)).toEqual(getTables(direct));
  });

  test('keeps the audit trail append-only', () => {
    const db = openWith(true);
    applyMigrationsUpTo(db, migrations, last);
    db.run(
      "INSERT INTO audit_events (id, occurred_at, actor_kind, action) VALUES ('a1', 1, 'system', 'test')"
    );
    expect(() => db.run("UPDATE audit_events SET action = 'other' WHERE id = 'a1'")).toThrow();
    expect(() => db.run("DELETE FROM audit_events WHERE id = 'a1'")).toThrow();
  });
});

describe('loadMigrations', () => {
  test('returns copies a caller can change without affecting the next caller', () => {
    const first = loadMigrations();
    const original = first[0]?.sql;
    if (first[0]) first[0].sql = 'changed';
    first.pop();
    const second = loadMigrations();
    expect(second).toHaveLength(migrations.length);
    expect(second[0]?.sql).toBe(original);
  });
});
