import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const BACKEND_ROOT = resolve(import.meta.dir, '../..');
const HOOK_SOURCE = resolve(BACKEND_ROOT, '../.husky/pre-commit');

const SCRATCH_PARENTS = [tmpdir(), join(BACKEND_ROOT, 'tmp')];

const PASSING_STUB = '#!/bin/sh\nexit 0\n';

const RECORDING_STUB = '#!/bin/sh\nprintf "%s\\n" "$*" >>"$HOOK_TOOL_LOG"\nexit 0\n';

const SPACE_SQUEEZING_FORMATTER = `#!/bin/sh
mode=""
for arg; do
  case "$arg" in
  --write) mode=write ;;
  --check) mode=check ;;
  esac
done
status=0
for arg; do
  case "$arg" in
  -*) continue ;;
  esac
  [ -f "$arg" ] || continue
  if [ "$mode" = write ]; then
    tr -s ' ' <"$arg" >"$arg.formatted"
    mv "$arg.formatted" "$arg"
  fi
  if [ "$mode" = check ] && grep -q '  ' "$arg"; then
    status=1
  fi
done
exit $status
`;

let scratch: string;
let repo: string;
let env: Record<string, string>;
let toolLog: string;

function writeFile(path: string, content: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
}

function run(args: string[]) {
  const result = Bun.spawnSync(args, { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(...args: string[]) {
  const result = run(['git', ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function writeInRepo(path: string, content: string) {
  writeFile(join(repo, path), content);
}

function readInRepo(path: string) {
  return readFileSync(join(repo, path), 'utf8');
}

function headContent(path: string) {
  return git('--literal-pathspecs', 'show', `HEAD:${path}`);
}

function stageLiteral(...paths: string[]) {
  git('--literal-pathspecs', 'add', '--', ...paths);
}

function commitTracked(...paths: string[]) {
  stageLiteral(...paths);
  git('commit', '--no-verify', '-q', '-m', 'baseline');
}

function commitWithHook() {
  return run(['git', 'commit', '-q', '-m', 'change under test']);
}

function hookRanToCompletion() {
  try {
    return readFileSync(toolLog, 'utf8').includes('run type-check');
  } catch {
    return false;
  }
}

function canExecute(script: string, scriptEnv: Record<string, string>) {
  try {
    return Bun.spawnSync([script], { env: scriptEnv }).exitCode === 0;
  } catch {
    return false;
  }
}

function isolatedEnv(stubBin: string, log: string) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => !entry[0].startsWith('GIT_') && entry[1] !== undefined
    )
  );
  return {
    ...inherited,
    PATH: `${stubBin}:${process.env.PATH ?? ''}`,
    HOOK_TOOL_LOG: log,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Hook Test',
    GIT_AUTHOR_EMAIL: 'hook-test@example.com',
    GIT_COMMITTER_NAME: 'Hook Test',
    GIT_COMMITTER_EMAIL: 'hook-test@example.com',
  };
}

function createExecutableScratch() {
  for (const parent of SCRATCH_PARENTS) {
    mkdirSync(parent, { recursive: true });
    const candidate = mkdtempSync(join(parent, 'pre-commit-hook-'));
    const stubBin = join(candidate, 'bin');
    const log = join(candidate, 'tool.log');
    writeFile(join(stubBin, 'npm'), RECORDING_STUB, 0o755);
    writeFile(join(stubBin, 'bun'), RECORDING_STUB, 0o755);
    const candidateEnv = isolatedEnv(stubBin, log);
    if (canExecute(join(stubBin, 'npm'), candidateEnv)) {
      return { dir: candidate, log, env: candidateEnv };
    }
    rmSync(candidate, { recursive: true, force: true });
  }
  throw new Error(`none of ${SCRATCH_PARENTS.join(', ')} can run scripts (noexec mount?)`);
}

beforeEach(() => {
  const created = createExecutableScratch();
  scratch = created.dir;
  toolLog = created.log;
  env = created.env;
  repo = join(scratch, 'repo');

  mkdirSync(repo, { recursive: true });
  git('init', '-q');
  git('config', 'core.hooksPath', '.husky');
  git('config', 'commit.gpgsign', 'false');

  mkdirSync(join(repo, '.husky'));
  copyFileSync(HOOK_SOURCE, join(repo, '.husky/pre-commit'));
  chmodSync(join(repo, '.husky/pre-commit'), 0o755);
  writeInRepo('.gitignore', 'node_modules\n');

  mkdirSync(join(repo, 'backend/src'), { recursive: true });
  copyFileSync(join(BACKEND_ROOT, 'biome.json'), join(repo, 'backend/biome.json'));
  symlinkSync(join(BACKEND_ROOT, 'node_modules'), join(repo, 'backend/node_modules'));

  writeFile(join(repo, 'frontend/node_modules/.bin/eslint'), PASSING_STUB, 0o755);
  writeFile(join(repo, 'frontend/node_modules/.bin/prettier'), SPACE_SQUEEZING_FORMATTER, 0o755);
  writeInRepo('frontend/package.json', '{}\n');

  stageLiteral('.gitignore', '.husky/pre-commit', 'backend/biome.json', 'frontend/package.json');
  git('commit', '--no-verify', '-q', '-m', 'scratch repo');
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('.husky/pre-commit', () => {
  test('commits the biome-fixed content of a badly formatted staged file', () => {
    writeInRepo('backend/src/a.ts', 'export const a   =  {b:1}\n');
    stageLiteral('backend/src/a.ts');

    const commit = commitWithHook();

    expect(commit.exitCode).toBe(0);
    expect(hookRanToCompletion()).toBe(true);
    expect(headContent('backend/src/a.ts')).toBe('export const a = { b: 1 };\n');
    expect(git('status', '--porcelain')).toBe('');
  });

  test('fixes and re-stages a staged file whose name has spaces', () => {
    writeInRepo('backend/src/my file.ts', 'export const spaced   =  {b:1}\n');
    stageLiteral('backend/src/my file.ts');

    const commit = commitWithHook();

    expect(commit.exitCode).toBe(0);
    expect(hookRanToCompletion()).toBe(true);
    expect(headContent('backend/src/my file.ts')).toBe('export const spaced = { b: 1 };\n');
    expect(git('status', '--porcelain')).toBe('');
  });

  test('re-stages a bracketed backend path without pulling in its unstaged sibling', () => {
    writeInRepo('backend/src/routes/[id]/a.ts', 'export const id = 1;\n');
    writeInRepo('backend/src/routes/i/a.ts', 'export const i = 1;\n');
    commitTracked('backend/src/routes/[id]/a.ts', 'backend/src/routes/i/a.ts');

    writeInRepo('backend/src/routes/[id]/a.ts', 'export const id   =  2\n');
    stageLiteral('backend/src/routes/[id]/a.ts');
    writeInRepo('backend/src/routes/i/a.ts', 'export const i   =  2\n');

    const commit = commitWithHook();

    expect(commit.exitCode).toBe(0);
    expect(hookRanToCompletion()).toBe(true);
    expect(headContent('backend/src/routes/[id]/a.ts')).toBe('export const id = 2;\n');
    expect(headContent('backend/src/routes/i/a.ts')).toBe('export const i = 1;\n');
    expect(readInRepo('backend/src/routes/i/a.ts')).toBe('export const i   =  2\n');
    expect(git('diff', '--name-only')).toBe('backend/src/routes/i/a.ts\n');
  });

  test('re-stages a bracketed SvelteKit route without pulling in its unstaged sibling', () => {
    const dynamicRoute = 'frontend/src/routes/vehicles/[id]/+page.svelte';
    const siblingRoute = 'frontend/src/routes/vehicles/i/+page.svelte';
    writeInRepo(dynamicRoute, '<p>vehicle</p>\n');
    writeInRepo(siblingRoute, '<p>i</p>\n');
    commitTracked(dynamicRoute, siblingRoute);

    writeInRepo(dynamicRoute, '<p>vehicle   detail</p>\n');
    stageLiteral(dynamicRoute);
    writeInRepo(siblingRoute, '<p>i   changed</p>\n');

    const commit = commitWithHook();

    expect(commit.exitCode).toBe(0);
    expect(hookRanToCompletion()).toBe(true);
    expect(headContent(dynamicRoute)).toBe('<p>vehicle detail</p>\n');
    expect(headContent(siblingRoute)).toBe('<p>i</p>\n');
    expect(readInRepo(siblingRoute)).toBe('<p>i   changed</p>\n');
  });

  test('refuses a partially staged file before rewriting it', () => {
    writeInRepo('backend/src/b.ts', 'export const b = 1;\n');
    commitTracked('backend/src/b.ts');

    writeInRepo('backend/src/b.ts', 'export const b   =  2\n');
    stageLiteral('backend/src/b.ts');
    writeInRepo('backend/src/b.ts', 'export const b   =  2\nexport const unstaged = 3;\n');

    const commit = commitWithHook();

    expect(commit.exitCode).not.toBe(0);
    expect(hookRanToCompletion()).toBe(false);
    expect(commit.stderr).toContain('also have unstaged changes');
    expect(commit.stderr).toContain('backend/src/b.ts');
    expect(headContent('backend/src/b.ts')).toBe('export const b = 1;\n');
    expect(readInRepo('backend/src/b.ts')).toBe(
      'export const b   =  2\nexport const unstaged = 3;\n'
    );
  });
});
