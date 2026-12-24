import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const BACKEND = join(import.meta.dir, '../..');
const SELF = relative(BACKEND, import.meta.path);
const RACE_HARNESS = /['"][^'"]*\/postgres-server-app['"]/;
const LOCK_SERVER_URL = /\bPOSTGRES_LOCK_TEST_URL\b/;

function scriptTargets(script: string): string[] {
  return script.split(/\s+/).filter((token) => token.endsWith('.test.ts'));
}

function runsIn(path: string, targets: readonly string[]): boolean {
  return targets.some((target) => (target.includes('/') ? path === target : path.endsWith(target)));
}

function needsLockServer(source: string): boolean {
  return RACE_HARNESS.test(source) || LOCK_SERVER_URL.test(source);
}

function testFiles(dir: string): string[] {
  return readdirSync(join(BACKEND, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return testFiles(path);
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

const { scripts } = JSON.parse(readFileSync(join(BACKEND, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
};
const targets = scriptTargets(scripts['test:postgres-locks'] ?? '');
const lockSuites = testFiles('src').filter(
  (path) => path !== SELF && needsLockServer(readFileSync(join(BACKEND, path), 'utf-8'))
);

describe('test:postgres-locks', () => {
  test('runs every suite that needs the lock-test Postgres server', () => {
    expect(lockSuites.length).toBeGreaterThan(20);
    expect(
      lockSuites.filter((path) => !runsIn(path, targets)),
      'Add these to test:postgres-locks in package.json, or name them *-race-server.test.ts'
    ).toEqual([]);
  });

  test('names only files that exist', () => {
    expect(targets.length).toBeGreaterThan(0);
    expect(
      targets.filter((target) => target.includes('/') && !existsSync(join(BACKEND, target)))
    ).toEqual([]);
  });

  test('the check matches exact paths and the race-server suffix, and spots lock-server suites', () => {
    const named = ['src/a/x-two-connections.test.ts', 'race-server.test.ts'];
    expect(runsIn('src/a/x-two-connections.test.ts', named)).toBe(true);
    expect(runsIn('src/b/y-race-server.test.ts', named)).toBe(true);
    expect(runsIn('src/b/x-two-connections.test.ts', named)).toBe(false);
    expect(runsIn('src/b/y-race.test.ts', named)).toBe(false);
    expect(needsLockServer("from '../../test-helpers/postgres-server-app';")).toBe(true);
    expect(needsLockServer('const url = process.env.POSTGRES_LOCK_TEST_URL;')).toBe(true);
    expect(needsLockServer("from '../../test-helpers/test-db';")).toBe(false);
  });
});
