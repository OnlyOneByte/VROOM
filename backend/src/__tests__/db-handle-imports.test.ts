import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countRatchet, ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');

const DIALECT_FILES = new Set(['db/async-sqlite.ts', 'db/async-postgres.ts', 'db/handle.ts']);
const DIALECT_DIRS = ['db/sqlite/', 'db/pg/'];

const SQLITE_HANDLE_TYPE =
  /\b(?:AsyncAppDatabase|AsyncHandle|AsyncTransaction|SqliteAppDatabase|SQLiteColumn|SQLiteTable)\b/;

const TOLERATED: string[] = [];

const SQLITE_ADAPTER_IMPORT =
  /(?:\bfrom\s+|\bimport\s*\(\s*)(['"])(?:\.{1,2}\/)+(?:db\/)?async-sqlite(?:\.ts)?\1/;

const ADAPTER_IMPORT_TOLERATED = ['app-context.ts', 'db/boot.ts', 'db/connection.ts'];

function productionSources(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (['__tests__', 'test-helpers', 'node_modules'].includes(entry)) continue;
      out.push(...productionSources(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts') && !entry.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

function isDialectFile(rel: string): boolean {
  return DIALECT_FILES.has(rel) || DIALECT_DIRS.some((dir) => rel.startsWith(dir));
}

function namesSqliteHandleType(src: string): boolean {
  return SQLITE_HANDLE_TYPE.test(src);
}

function importsSqliteAdapter(src: string): boolean {
  return SQLITE_ADAPTER_IMPORT.test(src);
}

function offendingSources(offends: (src: string) => boolean): string[] {
  return productionSources()
    .map((file) => relative(SRC_ROOT, file))
    .filter((rel) => !isDialectFile(rel))
    .filter((rel) => offends(readFileSync(join(SRC_ROOT, rel), 'utf-8')));
}

const DIALECT_NAME = /\b(?:ACTIVE_DIALECT|dialectFromUrl)\b/g;

const DIALECT_NAME_TOLERATED: Record<string, number> = {};

function dialectNameUses(src: string): number {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
  return code.match(DIALECT_NAME)?.length ?? 0;
}

countRatchet({
  name: 'Code outside db/ reads database capabilities, not the dialect name',
  tolerated: DIALECT_NAME_TOLERATED,
  guidance:
    'Branch on dbCapabilities() or ACTIVE_DATABASE from backend/src/db/dialect/active.ts, or ' +
    'add a dialect helper in backend/src/db/dialect/, instead of testing ACTIVE_DIALECT or ' +
    'calling dialectFromUrl(). See docs/conventions/AddingADatabase.md. ' +
    'New or grown sites:',
  scan: () => {
    const counts = new Map<string, number>();
    for (const file of productionSources()) {
      const rel = relative(SRC_ROOT, file);
      if (rel.startsWith('db/')) continue;
      const n = dialectNameUses(readFileSync(file, 'utf-8'));
      if (n > 0) counts.set(rel, n);
    }
    return counts;
  },
  probe: () => {
    expect(dialectNameUses("if (ACTIVE_DIALECT === 'pg') return;")).toBe(1);
    expect(dialectNameUses("import { ACTIVE_DIALECT } from '../db/dialect/active';")).toBe(1);
    expect(dialectNameUses('if (dbCapabilities().oneStatement) return;')).toBe(0);
    expect(dialectNameUses('// ACTIVE_DIALECT in a comment')).toBe(0);
    expect(dialectNameUses("import { ACTIVE_DIALECT as dialect } from './active';")).toBe(1);
    expect(dialectNameUses("if (dialectFromUrl(process.env.DATABASE_URL) === 'pg') {}")).toBe(1);
    expect(dialectNameUses("const { dialectFromUrl } = await import('./active');")).toBe(1);
  },
});

ratchet({
  name: 'Only the database adapters import the SQLite adapter module',
  tolerated: ADAPTER_IMPORT_TOLERATED,
  guidance:
    'Import inAsyncTransaction and the handle types from backend/src/db/handle.ts; only the ' +
    'database adapters and startup wiring open the SQLite adapter. New offenders:',
  scan: () => offendingSources(importsSqliteAdapter),
  probe: () => {
    expect(importsSqliteAdapter("import { inAsyncTransaction } from './async-sqlite';")).toBe(true);
    expect(importsSqliteAdapter("import { openAsyncDatabase } from '../../db/async-sqlite';")).toBe(
      true
    );
    expect(importsSqliteAdapter('import { openAsyncDatabase } from "../db/async-sqlite";')).toBe(
      true
    );
    expect(importsSqliteAdapter("const m = await import('./async-sqlite.ts');")).toBe(true);
    expect(importsSqliteAdapter("import { inAsyncTransaction } from '../../db/handle';")).toBe(
      false
    );
    expect(importsSqliteAdapter("import { drizzle } from 'drizzle-orm/sqlite-proxy';")).toBe(false);
  },
});

ratchet({
  name: 'Only the database adapters name SQLite handle types',
  tolerated: TOLERATED,
  guidance:
    'Type database handles with AppDb, AppTx or AppHandle from backend/src/db/handle.ts, so the ' +
    'code does not depend on one SQL dialect. See playbook plan byo-database. New offenders:',
  scan: () => offendingSources(namesSqliteHandleType),
  probe: () => {
    expect(namesSqliteHandleType("import type { AsyncHandle } from '../db/async-sqlite';")).toBe(
      true
    );
    expect(namesSqliteHandleType('constructor(private db: AsyncAppDatabase) {}')).toBe(true);
    expect(namesSqliteHandleType('change: (tx: AsyncTransaction) => Promise<T>')).toBe(true);
    expect(namesSqliteHandleType('function f(c: SQLiteColumn) {}')).toBe(true);
    expect(namesSqliteHandleType("import type { AppHandle } from '../db/handle';")).toBe(false);
    expect(namesSqliteHandleType('if (inAsyncTransaction()) return;')).toBe(false);
    expect(isDialectFile('db/async-sqlite.ts')).toBe(true);
    expect(isDialectFile('db/sqlite/schema.ts')).toBe(true);
    expect(isDialectFile('db/connection.ts')).toBe(false);
    expect(isDialectFile('db/schema.ts')).toBe(false);
  },
});

const LUCIA_SPECIFIER =
  /\b(?:from|import|require|module)\s*\(?\s*(['"`])(?:lucia|@lucia-auth\/[^'"`/]+)(?:\/[^'"`]*)?\1/;
const LUCIA_PACKAGE = /^(?:lucia|@lucia-auth\/[^/]+)(?:\/.*)?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

type SourceLoader = 'ts' | 'tsx' | 'js' | 'jsx';

function loaderFor(file: string): SourceLoader {
  const [, language = 'ts', jsx = ''] = /\.[cm]?([jt])s(x?)$/.exec(file) ?? [];
  return `${language}s${jsx}` as SourceLoader;
}

function parsedImports(src: string, loader: SourceLoader): string[] {
  const withoutShebang = src.replace(/^#!.*/, '');
  return new Bun.Transpiler({ loader }).scanImports(withoutShebang).map(({ path }) => path);
}

function importsLucia(src: string, loader: SourceLoader = 'ts'): boolean {
  return (
    LUCIA_SPECIFIER.test(src) ||
    parsedImports(src, loader).some((specifier) => LUCIA_PACKAGE.test(specifier))
  );
}

function everySource(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules') out.push(...everySource(full));
    } else if (SOURCE_FILE.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

ratchet({
  name: 'Nothing under src/ imports Lucia',
  tolerated: [],
  guidance:
    'Sessions run on SessionStore in backend/src/api/auth/session-store.ts. Import ' +
    'SESSION_COOKIE_NAME, generateSessionToken and the session types from there and from ' +
    'session-types.ts, never from lucia or @lucia-auth/*. Files importing Lucia:',
  scan: () =>
    everySource()
      .filter((file) => importsLucia(readFileSync(file, 'utf-8'), loaderFor(file)))
      .map((file) => relative(SRC_ROOT, file)),
  probe: () => {
    const lucia = (quote: string) => `${quote}lucia${quote}`;
    const adapter = (quote: string) => `${quote}@lucia-auth/adapter-drizzle${quote}`;
    const adapterSubpath = (quote: string) => `${quote}@lucia-auth/adapter-drizzle/sqlite${quote}`;
    const importing = [
      `import { Lucia } from ${lucia("'")};`,
      `import { Lucia } from${lucia('"')};`,
      `import { Lucia }from${lucia("'")}`,
      `import type { Session } from ${lucia('"')};`,
      `import { type Session } from${lucia("'")};`,
      `export type { Session } from ${lucia("'")};`,
      `export * from ${lucia('`')};`,
      `import { DrizzleSQLiteAdapter } from ${adapter("'")};`,
      `import { DrizzleSQLiteAdapter } from ${adapterSubpath('"')};`,
      `const { Lucia } = await import(${lucia("'")});`,
      `const { Lucia } = await import(${lucia('`')});`,
      `const { Lucia } = await import( ${lucia('"')} );`,
      `import ${lucia("'")};`,
      `import${lucia("'")};`,
      `const { Lucia } = require(${lucia("'")});`,
      `import lucia = require(${lucia('"')});`,
      `type Session = import(${lucia("'")}).Session;`,
      `declare module ${lucia("'")} {}`,
      `import { Lucia } from /* pinned */ ${lucia("'")};`,
      `const { Lucia } = await import(/* lazy */ ${lucia('`')});`,
    ];
    for (const source of importing) expect(importsLucia(source), source).toBe(true);
    const notImporting = [
      "import { createLucia } from '../lucia';",
      "import { SESSION_COOKIE_NAME } from './session-store';",
      "import { encodeBase32LowerCaseNoPadding } from '@oslojs/encoding';",
      `import { x } from ${lucia("'").replace('lucia', 'lucia-ish')};`,
      '// lucia is gone',
    ];
    for (const source of notImporting) expect(importsLucia(source), source).toBe(false);
    expect(importsLucia(`#!/usr/bin/env bun\nimport ${lucia("'")};`)).toBe(true);
    expect(importsLucia(`const view = <Login /> && import(${lucia("'")});`, 'tsx')).toBe(true);
    expect([
      loaderFor('a.ts'),
      loaderFor('a.d.ts'),
      loaderFor('a.mts'),
      loaderFor('a.tsx'),
    ]).toEqual(['ts', 'ts', 'ts', 'tsx']);
    expect([loaderFor('a.js'), loaderFor('a.cjs'), loaderFor('a.jsx')]).toEqual([
      'js',
      'js',
      'jsx',
    ]);
    const scanned = everySource();
    expect(scanned).toContain(import.meta.path);
    expect(scanned.map((file) => relative(SRC_ROOT, file))).toContain(
      'api/auth/__tests__/reference/session-dev.ts'
    );
  },
});
