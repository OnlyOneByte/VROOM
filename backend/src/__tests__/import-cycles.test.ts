import { describe, expect, mock, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative } from 'node:path';
import {
  addedSince,
  compareWithBase,
  jsonListAt,
  ratchet,
  type ShrinkOnlySpec,
} from '../test-helpers/debt-ratchet';
import CYCLE_ALLOWLIST from './import-cycles.allowlist.json';

const REPO_ROOT = join(import.meta.dir, '../../../');
const BASELINE_PATH = 'backend/src/__tests__/import-cycles.allowlist.json';
const BASELINE_BASE_REF = process.env.CYCLE_BASELINE_REF || undefined;
const BASELINE_SKIPPED =
  'skipped: set CYCLE_BASELINE_REF to the base revision to compare the baseline';
const NO_GIT_TO_BUILD_FIXTURES = !BASELINE_BASE_REF && Bun.which('git') === null;
const MISSING_GIT = '/nonexistent/vr-git';

interface TreeSpec {
  root: string;
  extensions: string[];
  skipDirs: string[];
  skipFiles: string[];
  keepUnusedImports: boolean;
  lib?: string;
}

const BACKEND: TreeSpec = {
  root: 'backend/src',
  extensions: ['.ts'],
  skipDirs: ['__tests__', 'test-helpers', 'node_modules'],
  skipFiles: [],
  keepUnusedImports: false,
};

const FRONTEND: TreeSpec = {
  root: 'frontend/src',
  extensions: ['.ts', '.svelte'],
  skipDirs: ['__tests__', '__mocks__', 'test-utils', 'node_modules'],
  skipFiles: ['frontend/src/test-setup.ts', 'frontend/src/test-env-mock.ts'],
  keepUnusedImports: true,
  lib: 'frontend/src/lib',
};

const LIB_ALIASES = ['#lib', '$lib'];

function sourceFiles(tree: TreeSpec, dir = join(REPO_ROOT, tree.root)): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!tree.skipDirs.includes(entry)) out.push(...sourceFiles(tree, full));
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

const NAMED_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*(['"][^'"]+['"])/g;

function keepInlineTypeImports(code: string): string {
  return code.replace(NAMED_IMPORT, (statement, names: string, spec: string) => {
    const specifiers = names
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    const typeOnly = specifiers.length > 0 && specifiers.every((name) => /^type\s/.test(name));
    return typeOnly ? `import ${spec}` : statement;
  });
}

function scriptOf(tree: TreeSpec, path: string, src: string): string {
  const code = path.endsWith('.svelte')
    ? [...src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')
    : src;
  const script = code.replace(/^#![^\n]*/, '');
  return tree.keepUnusedImports ? keepInlineTypeImports(script) : script;
}

function resolveImport(
  tree: TreeSpec,
  from: string,
  spec: string,
  known: Set<string>
): string | null {
  let base: string;
  const alias = tree.lib
    ? LIB_ALIASES.find((a) => spec === a || spec.startsWith(`${a}/`))
    : undefined;
  if (tree.lib && alias) {
    base = posix.join(tree.lib, spec.slice(alias.length));
  } else if (spec.startsWith('.')) {
    base = posix.join(posix.dirname(from), spec);
  } else {
    return null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    posix.join(base, 'index.ts'),
    base.replace(/\.js$/, '.ts'),
  ];
  return candidates.find((c) => known.has(c)) ?? null;
}

function importGraph(tree: TreeSpec, sources: Map<string, string>): Map<string, Set<string>> {
  const transpiler = new Bun.Transpiler({
    loader: 'ts',
    trimUnusedImports: !tree.keepUnusedImports,
  });
  const known = new Set(sources.keys());
  const graph = new Map<string, Set<string>>();
  for (const [path, src] of sources) {
    const targets = new Set<string>();
    for (const { path: spec } of transpiler.scanImports(scriptOf(tree, path, src))) {
      const target = resolveImport(tree, path, spec, known);
      if (target && target !== path) targets.add(target);
    }
    graph.set(path, targets);
  }
  return graph;
}

function stronglyConnected(graph: Map<string, Set<string>>): Map<string, number> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const component = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let next = 0;
  let components = 0;
  const lower = (v: string, to: number | undefined): void => {
    low.set(v, Math.min(low.get(v) ?? next, to ?? next));
  };
  const closeComponent = (root: string): void => {
    let w: string | undefined;
    do {
      w = stack.pop();
      if (w === undefined) break;
      onStack.delete(w);
      component.set(w, components);
    } while (w !== root);
    components++;
  };
  const visit = (v: string): void => {
    index.set(v, next);
    low.set(v, next);
    next++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        lower(v, low.get(w));
      } else if (onStack.has(w)) {
        lower(v, index.get(w));
      }
    }
    if (low.get(v) === index.get(v)) closeComponent(v);
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return component;
}

function cycleEdges(tree: TreeSpec, sources: Map<string, string>): string[] {
  const graph = importGraph(tree, sources);
  const component = stronglyConnected(graph);
  const edges: string[] = [];
  for (const [from, targets] of graph) {
    for (const to of targets) {
      if (component.get(from) === component.get(to)) edges.push(`${from} -> ${to}`);
    }
  }
  return edges;
}

function liveSources(tree: TreeSpec): Map<string, string> {
  return new Map(
    sourceFiles(tree).map((path) => [path, readFileSync(join(REPO_ROOT, path), 'utf-8')])
  );
}

function importEdgeCount(tree: TreeSpec): number {
  let edges = 0;
  for (const targets of importGraph(tree, liveSources(tree)).values()) edges += targets.size;
  return edges;
}

function fixture(files: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(files));
}

ratchet({
  name: 'no new import cycle',
  tolerated: CYCLE_ALLOWLIST,
  shrinkOnly: {
    baseRef: BASELINE_BASE_REF,
    readBase: (ref) => jsonListAt(ref, BASELINE_PATH),
    withoutBase: BASELINE_SKIPPED,
  },
  guidance:
    'These imports close a module cycle (static or lazy import(), type-only imports excluded). ' +
    'Move the shared code down into a module both sides can import, or invert the dependency by ' +
    'passing it in. Do not add the edge to backend/src/__tests__/import-cycles.allowlist.json; ' +
    'that list only shrinks. New edges inside a cycle:',
  scan: () => [
    ...cycleEdges(BACKEND, liveSources(BACKEND)),
    ...cycleEdges(FRONTEND, liveSources(FRONTEND)),
  ],
  probe: () => {
    expect(
      cycleEdges(
        BACKEND,
        fixture({
          'backend/src/a.ts': "import { b } from './b';\nexport const a = () => b;",
          'backend/src/b.ts': "import { c } from './dir';\nexport const b = () => c;",
          'backend/src/dir/index.ts': "export const c = async () => (await import('../a.ts')).a;",
          'backend/src/leaf.ts': "import { a } from './a';\nexport const leaf = a;",
        })
      ).sort()
    ).toEqual([
      'backend/src/a.ts -> backend/src/b.ts',
      'backend/src/b.ts -> backend/src/dir/index.ts',
      'backend/src/dir/index.ts -> backend/src/a.ts',
    ]);
    expect(
      cycleEdges(
        BACKEND,
        fixture({
          'backend/src/a.ts': "import type { B } from './b';\nexport const a = (b: B) => b;",
          'backend/src/b.ts': "import { a } from './a';\nexport const b = a;\nexport type B = 1;",
          'backend/src/c.ts': "import { D } from './d';\nexport const c = (d: D) => d;",
          'backend/src/d.ts': "import { c } from './c';\nexport const d = c;\nexport type D = 1;",
        })
      )
    ).toEqual([]);
    expect(
      cycleEdges(
        FRONTEND,
        fixture({
          'frontend/src/lib/x/index.ts': "export { default as View } from './view.svelte';",
          'frontend/src/lib/x/view.svelte':
            '<script lang="ts">\n  import { Item } from "$lib/x";\n</script>\n<Item />',
          'frontend/src/lib/s.svelte.ts': "import { t } from '#lib/t.js';\nexport const s = t;",
          'frontend/src/lib/t.ts': "import { s } from './s.svelte';\nexport const t = s;",
          'frontend/src/lib/u.ts': "import { type V } from './v';\nexport const u = (v: V) => v;",
          'frontend/src/lib/v.ts':
            "import { u } from './u';\nexport const v = u;\nexport type V = 1;",
        })
      ).sort()
    ).toEqual([
      'frontend/src/lib/s.svelte.ts -> frontend/src/lib/t.ts',
      'frontend/src/lib/t.ts -> frontend/src/lib/s.svelte.ts',
      'frontend/src/lib/u.ts -> frontend/src/lib/v.ts',
      'frontend/src/lib/v.ts -> frontend/src/lib/u.ts',
      'frontend/src/lib/x/index.ts -> frontend/src/lib/x/view.svelte',
      'frontend/src/lib/x/view.svelte -> frontend/src/lib/x/index.ts',
    ]);
    expect(importEdgeCount(BACKEND)).toBeGreaterThan(1000);
    expect(importEdgeCount(FRONTEND)).toBeGreaterThan(2000);
    expect(sourceFiles(BACKEND).length).toBeGreaterThan(200);
    expect(sourceFiles(FRONTEND).length).toBeGreaterThan(500);
  },
});

const FIXTURE_GIT_ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@vroom.test',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@vroom.test',
};

function gitDirOf(repo: string): string {
  return join(repo, '.git');
}

function git(repo: string, args: string[]): string {
  const run = Bun.spawnSync(['git', ...args], { cwd: repo, env: FIXTURE_GIT_ENV });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function withBaselineRepo(
  use: (repo: string, commit: (files: Record<string, string>) => string) => void
) {
  const repo = mkdtempSync(join(tmpdir(), 'cycle-baseline-'));
  try {
    git(repo, ['init', '-q']);
    use(repo, (files) => {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), content);
      }
      git(repo, ['add', '-A']);
      git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture']);
      return git(repo, ['rev-parse', 'HEAD']);
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function baselineIn(repo: string, baseRef: string | undefined): ShrinkOnlySpec {
  return {
    baseRef,
    readBase: (ref) => jsonListAt(ref, BASELINE_PATH, { gitDir: gitDirOf(repo) }),
    withoutBase: BASELINE_SKIPPED,
  };
}

describe('the cycle baseline only shrinks against the base revision', () => {
  test('an added entry, or one replaced by another, counts as added; removals do not', () => {
    const base = ['a -> b', 'b -> a', 'c -> d'];
    expect(addedSince(base, ['a -> b'])).toEqual([]);
    expect(addedSince(base, [...base, 'e -> f', 'f -> e'])).toEqual(['e -> f', 'f -> e']);
    expect(addedSince(base, ['a -> b', 'b -> a', 'c -> x'])).toEqual(['c -> x']);
  });

  test.skipIf(NO_GIT_TO_BUILD_FIXTURES)(
    'it reads the baseline as committed at a revision, and an empty baseline is valid',
    () => {
      withBaselineRepo((repo, commit) => {
        const tracked = commit({ [BASELINE_PATH]: '["a -> b", "b -> a"]\n' });
        const retired = commit({ [BASELINE_PATH]: '[]\n' });
        expect(jsonListAt(tracked, BASELINE_PATH, { gitDir: gitDirOf(repo) })).toEqual([
          'a -> b',
          'b -> a',
        ]);
        expect(jsonListAt(retired, BASELINE_PATH, { gitDir: gitDirOf(repo) })).toEqual([]);
        expect(compareWithBase(baselineIn(repo, retired), [])).toEqual({ added: [] });
        expect(compareWithBase(baselineIn(repo, retired), ['a -> b'])).toEqual({
          added: ['a -> b'],
        });
        expect(compareWithBase(baselineIn(repo, tracked), ['a -> b'])).toEqual({ added: [] });
      });
    }
  );

  test.skipIf(NO_GIT_TO_BUILD_FIXTURES)(
    'an entry whose file was renamed since the base follows the rename; a new edge still counts',
    () => {
      withBaselineRepo((repo, commit) => {
        const base = commit({
          [BASELINE_PATH]: '["src/a.ts -> src/b.ts", "src/b.ts -> src/a.ts"]\n',
          'src/a.ts': 'export const a = 1;\nexport const shared = "fixture body";\n',
        });
        rmSync(join(repo, 'src/a.ts'));
        commit({ 'src/c.ts': 'export const a = 1;\nexport const shared = "fixture body";\n' });
        expect(jsonListAt(base, BASELINE_PATH, { gitDir: gitDirOf(repo) })).toEqual([
          'src/c.ts -> src/b.ts',
          'src/b.ts -> src/c.ts',
        ]);
        expect(
          compareWithBase(baselineIn(repo, base), ['src/b.ts -> src/c.ts', 'src/c.ts -> src/b.ts'])
        ).toEqual({ added: [] });
        expect(compareWithBase(baselineIn(repo, base), ['src/c.ts -> src/d.ts'])).toEqual({
          added: ['src/c.ts -> src/d.ts'],
        });
      });
    }
  );

  test.skipIf(NO_GIT_TO_BUILD_FIXTURES)(
    'with a base ref, a revision it cannot see or a missing or unreadable baseline fails',
    () => {
      withBaselineRepo((repo, commit) => {
        const withoutBaseline = commit({ 'README.md': 'fixture\n' });
        const notAList = commit({ [BASELINE_PATH]: '{"a -> b": true}\n' });
        const notJson = commit({ [BASELINE_PATH]: 'a -> b\n' });
        expect(() => compareWithBase(baselineIn(repo, 'no-such-revision-vr'), [])).toThrow(
          `git show no-such-revision-vr:${BASELINE_PATH} failed`
        );
        expect(() => compareWithBase(baselineIn(repo, withoutBaseline), [])).toThrow(
          `git show ${withoutBaseline}:${BASELINE_PATH} failed`
        );
        expect(() => compareWithBase(baselineIn(repo, notAList), [])).toThrow(
          'is not a JSON list of strings'
        );
        expect(() => compareWithBase(baselineIn(repo, notJson), [])).toThrow();
      });
    }
  );

  test('with a base ref but no Git to read it, the comparison fails instead of passing', () => {
    const spec: ShrinkOnlySpec = {
      baseRef: 'origin/dev',
      readBase: (ref) => jsonListAt(ref, BASELINE_PATH, { git: MISSING_GIT }),
      withoutBase: BASELINE_SKIPPED,
    };
    expect(() => compareWithBase(spec, [])).toThrow(`git show origin/dev:${BASELINE_PATH} failed`);
  });

  test('with no base ref, the comparison is skipped and says so without running Git', () => {
    const readBase = mock((ref: string) => jsonListAt(ref, BASELINE_PATH, { git: MISSING_GIT }));
    const comparison = compareWithBase(
      { baseRef: undefined, readBase, withoutBase: BASELINE_SKIPPED },
      ['a -> b']
    );
    expect(comparison).toEqual({ skipped: BASELINE_SKIPPED });
    expect(readBase).not.toHaveBeenCalled();
  });
});
