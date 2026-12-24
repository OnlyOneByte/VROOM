import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const BACKEND = join(import.meta.dir, '../..');
const SELF = relative(BACKEND, import.meta.path);
const RACE_SERVER_SUFFIX = 'race-server.test.ts';
const RACE_HARNESS = /['"][^'"]*\/postgres-server-app(?:\.[cm]?[jt]s)?['"]/;
const LOCK_SERVER_URL = /\bPOSTGRES_LOCK_TEST_URL\b/;
const BUN_TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const FLAGS_WITH_VALUE = new Set([
  '--timeout',
  '--preload',
  '--rerun-each',
  '-t',
  '--test-name-pattern',
]);

function scriptSelectors(script: string): string[] {
  return script.split('&&').flatMap((command) => {
    const tokens = command.trim().split(/\s+/);
    const at = tokens.findIndex((token, i) => token === 'bun' && tokens[i + 1] === 'test');
    if (at < 0) return [];
    const selectors: string[] = [];
    for (let i = at + 2; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      if (FLAGS_WITH_VALUE.has(token)) i++;
      else if (!token.startsWith('-')) selectors.push(token);
    }
    return selectors;
  });
}

function runsIn(path: string, selectors: readonly string[]): boolean {
  return selectors.some((selector) =>
    selector === RACE_SERVER_SUFFIX ? path.endsWith(selector) : path === selector
  );
}

function unresolved(selectors: readonly string[], files: readonly string[]): string[] {
  return selectors.filter((selector) =>
    selector === RACE_SERVER_SUFFIX
      ? !files.some((file) => file.endsWith(selector))
      : !files.includes(selector)
  );
}

function needsLockServer(source: string): boolean {
  return RACE_HARNESS.test(source) || LOCK_SERVER_URL.test(source);
}

function isTestFile(name: string): boolean {
  return BUN_TEST_FILE.test(name);
}

function testFiles(dir: string): string[] {
  return readdirSync(join(BACKEND, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(path);
    return isTestFile(entry.name) ? [path] : [];
  });
}

const { scripts } = JSON.parse(readFileSync(join(BACKEND, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
};
const selectors = scriptSelectors(scripts['test:postgres-locks'] ?? '');
const allTests = testFiles('src');
const lockSuites = allTests.filter(
  (path) => path !== SELF && needsLockServer(readFileSync(join(BACKEND, path), 'utf-8'))
);

describe('test:postgres-locks', () => {
  test('runs every suite that needs the lock-test Postgres server', () => {
    expect(lockSuites.length).toBeGreaterThan(20);
    expect(
      lockSuites.filter((path) => !runsIn(path, selectors)),
      `Add these to test:postgres-locks in package.json, or name them *-${RACE_SERVER_SUFFIX}`
    ).toEqual([]);
  });

  test('names only test files that exist, and the race-server suffix', () => {
    expect(selectors.length).toBeGreaterThan(0);
    expect(
      unresolved(selectors, allTests),
      'test:postgres-locks names a file that is not a test file under src/; use its path from backend/'
    ).toEqual([]);
  });

  test('reads every selector of every bun test command in the script', () => {
    expect(
      scriptSelectors(
        'A=1 bun test --timeout 30000 src/a/x.test.ts race-server.test.ts && B=1 bun test --bail src/b/y.test.ts'
      )
    ).toEqual(['src/a/x.test.ts', 'race-server.test.ts', 'src/b/y.test.ts']);
  });

  test('matches exact paths and the race-server suffix only', () => {
    const named = ['src/a/x-two-connections.test.ts', RACE_SERVER_SUFFIX];
    expect(runsIn('src/a/x-two-connections.test.ts', named)).toBe(true);
    expect(runsIn('src/b/y-race-server.test.ts', named)).toBe(true);
    expect(runsIn('src/b/x-two-connections.test.ts', named)).toBe(false);
    expect(runsIn('src/b/y-race.test.ts', named)).toBe(false);
    expect(runsIn('src/b/y-race-server.spec.ts', named)).toBe(false);
    expect(runsIn('src/a/x-two-connections.test.ts', ['x-two-connections.test.ts'])).toBe(false);
  });

  test('reports a named file that does not exist, by path or by bare name', () => {
    const files = ['src/a/x.test.ts', 'src/b/y-race-server.test.ts'];
    expect(unresolved(['src/a/x.test.ts', RACE_SERVER_SUFFIX], files)).toEqual([]);
    expect(unresolved(['src/a/gone.test.ts'], files)).toEqual(['src/a/gone.test.ts']);
    expect(unresolved(['missing-lock-case.test.ts'], files)).toEqual(['missing-lock-case.test.ts']);
    expect(unresolved(['x.test.ts'], files)).toEqual(['x.test.ts']);
    expect(unresolved([RACE_SERVER_SUFFIX], ['src/a/x.test.ts'])).toEqual([RACE_SERVER_SUFFIX]);
  });

  test('spots lock-server suites however they import the harness, under any test file name', () => {
    expect(needsLockServer("from '../../test-helpers/postgres-server-app';")).toBe(true);
    expect(needsLockServer('from "../postgres-server-app.ts";')).toBe(true);
    expect(needsLockServer("await import('../test-helpers/postgres-server-app.js')")).toBe(true);
    expect(needsLockServer('const url = process.env.POSTGRES_LOCK_TEST_URL;')).toBe(true);
    expect(needsLockServer("from '../../test-helpers/test-db';")).toBe(false);
    expect(needsLockServer("from '../postgres-server-app-extra';")).toBe(false);
    expect(isTestFile('pool-cleanup.test.ts')).toBe(true);
    expect(isTestFile('pool-cleanup.spec.ts')).toBe(true);
    expect(isTestFile('pool_cleanup_test.tsx')).toBe(true);
    expect(isTestFile('postgres-server-app.ts')).toBe(false);
  });
});
