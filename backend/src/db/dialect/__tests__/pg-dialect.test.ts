import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { is } from 'drizzle-orm';
import { jsonb, PgDialect, PgTable, pgTable } from 'drizzle-orm/pg-core';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as pgSchema from '../../pg/schema';
import * as active from '../../schema';
import * as sqliteSchema from '../../sqlite/schema';
import { ACTIVE_DIALECT, dialectFromUrl } from '../active';
import { DIALECT_SQL, looksLikeDriverError } from '../index';

const pgProbe = pgTable('probe', { prefs: jsonb('prefs') });

describe('the Postgres JSON helpers render compact, stable SQL', () => {
  test('a 20-provider backup update binds few parameters and fences each subquery', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const entries = Object.fromEntries(ids.map((id) => [id, { enabled: true, keep: 5 }]));
    const providers = Object.fromEntries(ids.map((id) => [id, { lastBackupAt: '2024-06-01' }]));
    const pg = DIALECT_SQL.pg;
    const query = pg.jsonMergePatch(pg.jsonAddMissingEntries(pgProbe.prefs, 'providers', entries), {
      providers,
    });
    const rendered = new PgDialect().sqlToQuery(query);
    expect(rendered.params.length).toBeLessThan(400);
    const bound = rendered.sql.match(/ AS m\b/g)?.length ?? 0;
    expect(bound).toBeGreaterThan(20);
    expect(rendered.sql.match(/ AS m OFFSET 0\)/g)?.length).toBe(bound);
  });

  test('JSON values in a merge bind as text, so Bun.sql does not encode them a second time', () => {
    const pg = DIALECT_SQL.pg;
    const query = pg.jsonMergePatch(
      pg.jsonAddMissingEntries(pgProbe.prefs, 'providers', { p: { enabled: true } }),
      { geo: 'provider-id', providers: { p: { keep: 3 } } }
    );
    const rendered = new PgDialect().sqlToQuery(query);
    expect(rendered.sql).not.toMatch(/\$\d+::jsonb/);
    for (const value of ['"provider-id"', '3', '{"enabled":true}']) {
      const at = rendered.params.indexOf(value);
      expect(at, value).toBeGreaterThanOrEqual(0);
      expect(rendered.sql).toContain(`($${at + 1}::text)::jsonb`);
    }
  });

  test('the same JSON update gives the same SQL text', () => {
    const render = () =>
      new PgDialect().sqlToQuery(
        DIALECT_SQL.pg.jsonMergePatch(pgProbe.prefs, { a: { b: 1 }, c: null })
      ).sql;
    expect(render()).toBe(render());
  });
});

describe('a wrapped Bun.sql error', () => {
  test('without a SQLSTATE still counts as a driver error through the cause chain', () => {
    const closed = Object.assign(new Error('Connection closed'), {
      code: 'ERR_POSTGRES_CONNECTION_CLOSED',
    });
    const wrapped = new Error('Failed query: select 1', { cause: closed });
    expect(looksLikeDriverError(wrapped)).toBe(true);
    expect(looksLikeDriverError(new Error('Failed query', { cause: new Error('EPIPE') }))).toBe(
      false
    );
  });
});

describe('the active dialect', () => {
  test('is chosen from DATABASE_URL', () => {
    expect(dialectFromUrl(undefined)).toBe('sqlite');
    expect(dialectFromUrl(':memory:')).toBe('sqlite');
    expect(dialectFromUrl('./data/vroom.db')).toBe('sqlite');
    expect(dialectFromUrl('postgres://u@h/db')).toBe('pg');
    expect(dialectFromUrl('POSTGRESQL://u@h/db')).toBe('pg');
  });

  test('is SQLite in the test run, and db/schema exports the SQLite tables', () => {
    expect(ACTIVE_DIALECT).toBe('sqlite');
    expect(active.expenses).toBe(sqliteSchema.expenses);
    expect(is(active.users, SQLiteTable)).toBe(true);
  });

  test('a Postgres URL switches db/schema to the Postgres tables and getDb() refuses the SQLite handle', () => {
    const script = [
      "const schema = await import('./src/db/schema.ts');",
      "const pg = await import('./src/db/pg/schema.ts');",
      "const conn = await import('./src/db/connection.ts');",
      'let refused = "";',
      'try { conn.getDb(); } catch (e) { refused = e.message; }',
      'console.log(JSON.stringify({ same: schema.expenses === pg.expenses, refused }));',
    ].join('\n');
    const run = Bun.spawnSync(['bun', '-e', script], {
      cwd: join(import.meta.dir, '../../../..'),
      env: { ...process.env, DATABASE_URL: 'postgres://user@127.0.0.1:1/vroom', NODE_ENV: 'test' },
      timeout: 30_000,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1) ?? '{}');
    expect(out.same, run.stderr.toString()).toBe(true);
    expect(out.refused).toContain('the SQLite handle is not available');
    expect(is(pgSchema.expenses, PgTable)).toBe(true);
  });
});
