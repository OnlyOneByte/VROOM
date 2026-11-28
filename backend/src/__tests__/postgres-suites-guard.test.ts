import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BACKEND = join(import.meta.dir, '../..');
const LIST = join(BACKEND, 'src/test-helpers/postgres-suites.txt');

const SQLITE_ONLY = /\bctx\.sqlite\b|\bgetDb\(\)/;

const listed = readFileSync(LIST, 'utf-8').split('\n').filter(Boolean);

function sqliteOnlyLines(source: string): string[] {
  return source.split('\n').filter((line) => SQLITE_ONLY.test(line));
}

describe('postgres-suites.txt', () => {
  test('is sorted, has no duplicates, and every entry exists', () => {
    expect(listed.length).toBeGreaterThan(200);
    expect([...new Set(listed)].sort()).toEqual(listed);
    expect(listed.filter((path) => !existsSync(join(BACKEND, path)))).toEqual([]);
  });

  test('no listed suite reaches the database through raw SQLite', () => {
    const offenders = listed.flatMap((path) =>
      sqliteOnlyLines(readFileSync(join(BACKEND, path), 'utf-8')).map(
        (line) => `${path}: ${line.trim()}`
      )
    );
    expect(
      offenders,
      'These calls throw or hit SQLite under TEST_DB=postgres. Use ctx.sql or appContext().asyncDb'
    ).toEqual([]);
  });

  test('the check catches ctx.sqlite and getDb() but not ctx.sql', () => {
    expect(sqliteOnlyLines("ctx.sqlite.run('x')\nconst db = getDb();")).toHaveLength(2);
    expect(sqliteOnlyLines("await ctx.sql.run('x')\nopenAsyncDatabase(sqlite)")).toEqual([]);
  });
});
