import { describe, expect, test } from 'bun:test';

export interface RatchetSpec {
  name: string;
  scan: () => string[];
  tolerated: Iterable<string>;
  guidance: string;
  probe: () => void;
  kind?: 'debt' | 'exclusion';
  shrinkOnly?: ShrinkOnlySpec;
}

export interface ShrinkOnlySpec {
  baseRef: string | undefined;
  readBase: (ref: string) => string[];
  withoutBase: string;
}

export function addedSince(base: Iterable<string>, head: Iterable<string>): string[] {
  const before = new Set(base);
  return [...new Set(head)].filter((entry) => !before.has(entry)).sort();
}

export interface GitReader {
  gitDir?: string;
  git?: string;
}

function spawnGit(git: string, args: string[]) {
  try {
    return Bun.spawnSync([git, ...args]);
  } catch (error) {
    const why = error instanceof Error ? error.message : `${error}`;
    return { exitCode: null, stdout: '', stderr: why };
  }
}

function runGit(args: string[], { gitDir, git = 'git' }: GitReader): string {
  const repo = gitDir ? ['--git-dir', gitDir] : [];
  const run = spawnGit(git, [...repo, ...args]);
  if (run.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${run.stderr.toString().trim()}`);
  }
  return run.stdout.toString();
}

function renamesSince(ref: string, reader: GitReader): Map<string, string> {
  const diff = runGit(['diff', '--name-status', '-M', '--diff-filter=R', ref, 'HEAD'], reader);
  const pairs = diff
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  return new Map(pairs.map(([, from = '', to = '']) => [from, to]));
}

function followRenames(entry: string, renames: Map<string, string>): string {
  return entry
    .split(' ')
    .map((token) => renames.get(token) ?? token)
    .join(' ');
}

export function jsonListAt(ref: string, repoPath: string, reader: GitReader = {}): string[] {
  const list: unknown = JSON.parse(runGit(['show', `${ref}:${repoPath}`], reader));
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new Error(`${ref}:${repoPath} is not a JSON list of strings`);
  }
  const renames = renamesSince(ref, reader);
  return list.map((entry) => followRenames(entry, renames));
}

export type BaseComparison = { skipped: string } | { added: string[] };

export function compareWithBase(spec: ShrinkOnlySpec, tolerated: Iterable<string>): BaseComparison {
  if (!spec.baseRef) return { skipped: spec.withoutBase };
  return { added: addedSince(spec.readBase(spec.baseRef), tolerated) };
}

function shrinkOnlyTest(spec: ShrinkOnlySpec, tolerated: string[], kind: string): void {
  const name = `no entry added to the tolerated ${kind} list since the base revision`;
  if (!spec.baseRef) {
    test.skip(`${name} (${spec.withoutBase})`, () => {});
    return;
  }
  test(name, () => {
    const comparison = compareWithBase(spec, tolerated);
    const added = 'added' in comparison ? comparison.added : [];
    expect(
      added,
      `The tolerated list only shrinks. These entries are not in ${spec.baseRef}; fix the code instead:\n${added.join('\n')}`
    ).toEqual([]);
  });
}

function staleAdvice(kind: 'debt' | 'exclusion'): string {
  return kind === 'exclusion'
    ? 'no longer offend, so the exclusion is inaccurate. Delete the entr(y/ies) — keeping them ' +
        'means a real regression at that path would be silently tolerated'
    : 'are fixed. Delete their entr(y/ies) from the tolerated list so the guard tightens behind ' +
        'you; leaving them in silently re-permits the defect at that path';
}

export function ratchet(spec: RatchetSpec): void {
  const kind = spec.kind ?? 'debt';

  describe(spec.name, () => {
    const offenders = [...new Set(spec.scan())].sort();
    const tolerated = [...new Set(spec.tolerated)].sort();

    test(`the matcher still matches what it polices (proven on fixtures, not on live ${kind})`, () => {
      spec.probe();
    });

    test(`no new site outside the tolerated ${kind} list`, () => {
      const unexpected = offenders.filter((o) => !tolerated.includes(o));
      expect(unexpected, `${spec.guidance}\n${unexpected.join('\n')}`).toEqual([]);
    });

    test(`no stale entry in the tolerated ${kind} list`, () => {
      const stale = tolerated.filter((t) => !offenders.includes(t));
      expect(stale, `These ${staleAdvice(kind)}:\n${stale.join('\n')}`).toEqual([]);
    });

    if (spec.shrinkOnly) shrinkOnlyTest(spec.shrinkOnly, tolerated, kind);
  });
}

export function countRatchet(spec: {
  name: string;
  scan: () => Map<string, number>;
  tolerated: Record<string, number>;
  guidance: string;
  probe: () => void;
}): void {
  describe(spec.name, () => {
    const counts = spec.scan();
    const toleratedKeys = Object.keys(spec.tolerated).sort();

    test('the matcher still matches what it polices (proven on fixtures, not on live counts)', () => {
      spec.probe();
    });

    test('no new site outside the tolerated list', () => {
      const unexpected = [...counts.keys()].filter((f) => !(f in spec.tolerated)).sort();
      expect(unexpected, `${spec.guidance}\n${unexpected.join('\n')}`).toEqual([]);
    });

    test('no tolerated site has grown', () => {
      const grown = [...counts.entries()]
        .filter(([file, n]) => file in spec.tolerated && n > (spec.tolerated[file] ?? 0))
        .map(([file, n]) => `${file}: ${n} > ${spec.tolerated[file]} tolerated`)
        .sort();
      expect(grown, `${spec.guidance}\n${grown.join('\n')}`).toEqual([]);
    });

    test('no tolerated count is stale (fixed sites must be removed, lowered counts tightened)', () => {
      const stale = toleratedKeys
        .filter((file) => (counts.get(file) ?? 0) < (spec.tolerated[file] ?? 0))
        .map(
          (file) => `${file}: ${counts.get(file) ?? 0} actual < ${spec.tolerated[file]} tolerated`
        );
      expect(
        stale,
        'Lower these counts (or delete the entry at 0) so the ceiling tightens behind your fix:\n' +
          stale.join('\n')
      ).toEqual([]);
    });
  });
}
