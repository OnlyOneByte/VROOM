import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countRatchet } from '../test-helpers/debt-ratchet';
import OVERSIZE_ALLOWLIST from './file-size.allowlist.json';

const REPO_ROOT = join(import.meta.dir, '../../../');
const LINE_CAP = 800;

interface Tree {
  root: string;
  extensions: string[];
  skipDirs: string[];
  skipFiles: string[];
}

const BACKEND: Tree = {
  root: 'backend/src',
  extensions: ['.ts'],
  skipDirs: ['__tests__', 'test-helpers'],
  skipFiles: [],
};
const FRONTEND: Tree = {
  root: 'frontend/src',
  extensions: ['.ts', '.svelte'],
  skipDirs: ['__tests__', '__mocks__', 'test-utils'],
  skipFiles: ['frontend/src/test-setup.ts', 'frontend/src/test-env-mock.ts'],
};
const TREES = [BACKEND, FRONTEND];

function sourceFiles(tree: Tree, dir: string = join(REPO_ROOT, tree.root)): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules' && !tree.skipDirs.includes(entry)) {
        out.push(...sourceFiles(tree, full));
      }
    } else if (
      tree.extensions.some((ext) => entry.endsWith(ext)) &&
      !entry.endsWith('.d.ts') &&
      !/\.(?:test|spec)\./.test(entry)
    ) {
      out.push(relative(REPO_ROOT, full).split('\\').join('/'));
    }
  }
  return out.filter((path) => !tree.skipFiles.includes(path));
}

function lineCount(src: string): number {
  if (src === '') return 0;
  return src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
}

function oversized(files: Map<string, string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [path, src] of files) {
    const lines = lineCount(src);
    if (lines > LINE_CAP) counts.set(path, lines);
  }
  return counts;
}

countRatchet({
  name: `production source files stay within ${LINE_CAP} lines`,
  tolerated: OVERSIZE_ALLOWLIST,
  guidance:
    `Production files in backend/src and frontend/src are capped at ${LINE_CAP} lines. Split the ` +
    'file by responsibility (a helper module, a child component, a domain service) instead of ' +
    'raising its entry in backend/src/__tests__/file-size.allowlist.json; that list only ' +
    'shrinks. New or grown files:',
  scan: () => {
    const files = new Map<string, string>();
    for (const tree of TREES) {
      for (const path of sourceFiles(tree)) {
        files.set(path, readFileSync(join(REPO_ROOT, path), 'utf-8'));
      }
    }
    return oversized(files);
  },
  probe: () => {
    const body = (n: number) => 'x\n'.repeat(n);
    expect(lineCount('')).toBe(0);
    expect(lineCount('a')).toBe(1);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a\nb')).toBe(2);
    expect([
      ...oversized(
        new Map([
          ['at-cap.ts', body(LINE_CAP)],
          ['over-cap.svelte', body(LINE_CAP + 1)],
        ])
      ),
    ]).toEqual([['over-cap.svelte', LINE_CAP + 1]]);
    expect(sourceFiles(BACKEND).length).toBeGreaterThan(200);
    expect(sourceFiles(FRONTEND).length).toBeGreaterThan(500);
  },
});
