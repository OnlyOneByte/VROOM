import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const BACKEND = join(import.meta.dir, '../..');
const SELF = relative(BACKEND, import.meta.path);
const RACE_MARKERS = ['postgres-server-app', 'POSTGRES_LOCK_TEST_URL'];
const BUN_TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FLAGS_WITH_VALUE = new Set([
  '--timeout',
  '--preload',
  '--rerun-each',
  '-t',
  '--test-name-pattern',
]);

function isRaceFile(source: string): boolean {
  return RACE_MARKERS.some((marker) => source.includes(marker));
}

function scriptSelectors(script: string): string[] {
  return script.split(/&&|;/).flatMap((segment) => {
    const tokens = segment.trim().split(/\s+/);
    const at = tokens.findIndex((token) => !ENV_ASSIGNMENT.test(token));
    if (tokens[at] !== 'bun' || tokens[at + 1] !== 'test') return [];
    const selectors: string[] = [];
    for (let i = at + 2; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      if (FLAGS_WITH_VALUE.has(token)) i++;
      else if (!token.startsWith('-')) selectors.push(token);
    }
    return selectors;
  });
}

function covers(selector: string, path: string): boolean {
  return path.includes(selector);
}

function runsIn(path: string, selectors: readonly string[]): boolean {
  return selectors.some((selector) => covers(selector, path));
}

function unresolved(selectors: readonly string[], files: readonly string[]): string[] {
  return selectors.filter((selector) => !files.some((file) => covers(selector, file)));
}

function testFiles(dir: string): string[] {
  return readdirSync(join(BACKEND, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(path);
    return BUN_TEST_FILE.test(entry.name) ? [path] : [];
  });
}

const { scripts } = JSON.parse(readFileSync(join(BACKEND, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
};
const selectors = scriptSelectors(scripts['test:postgres-locks'] ?? '');
const allTests = testFiles('src');
const raceFiles = allTests.filter(
  (path) => path !== SELF && isRaceFile(readFileSync(join(BACKEND, path), 'utf-8'))
);

describe('test:postgres-locks', () => {
  test('runs every race file', () => {
    expect(raceFiles.length).toBeGreaterThan(20);
    expect(
      raceFiles.filter((path) => !runsIn(path, selectors)),
      'Add these to test:postgres-locks in package.json, or name them *-race-server.test.ts'
    ).toEqual([]);
  });

  test('names only selectors that match an existing test file', () => {
    expect(selectors.length).toBeGreaterThan(0);
    expect(
      unresolved(selectors, allTests),
      'test:postgres-locks names a test file that does not exist under src/'
    ).toEqual([]);
  });

  const files = ['src/db/__tests__/pool-server.test.ts', 'src/a/__tests__/x-race-server.test.ts'];
  const basename = scriptSelectors('bun test pool-server.test.ts');
  const cases: { name: string; actual: unknown; expected: unknown }[] = [
    {
      name: 'detects a template-literal import of the harness',
      actual: isRaceFile('const { openServerApp } = await import(`../postgres-server-app`);'),
      expected: true,
    },
    {
      name: 'accepts a basename selector of an existing file',
      actual: { runs: runsIn(files[0] ?? '', basename), unresolved: unresolved(basename, files) },
      expected: { runs: true, unresolved: [] },
    },
    {
      name: 'ignores the arguments of a command that is not bun test',
      actual: scriptSelectors(
        'A=1 bun test --timeout 30000 race-server.test.ts && echo bun test pool-server.test.ts'
      ),
      expected: ['race-server.test.ts'],
    },
    {
      name: 'rejects a selector that matches no existing file',
      actual: unresolved(
        scriptSelectors('A=1 bun test --timeout 30000 gone.test.ts; bun test x-race-server'),
        files
      ),
      expected: ['gone.test.ts'],
    },
  ];
  test.each(cases)('$name', ({ actual, expected }) => {
    expect(actual).toEqual(expected);
  });
});
