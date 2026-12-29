import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MUSL_BIOME_PACKAGE, resolveMuslBiome } from '../../scripts/musl-biome';

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIOME = '@biomejs/biome';
const MUSL_BIOME = MUSL_BIOME_PACKAGE;
const MUSL_SCRIPTS = ['check:musl', 'check:musl:fix'];
const MUSL_RUNNER = 'bun scripts/musl-biome.ts check ';
const FIXTURE_RANGE = '^2.6.12';
type PackageJson = {
  scripts: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};
type LockEntry = [string, string, Record<string, unknown>, string];
type BunLock = {
  workspaces: Record<string, { devDependencies?: Record<string, string> }>;
  packages: Record<string, LockEntry>;
};

function backendFile(name: string): string {
  return readFileSync(join(BACKEND_ROOT, name), 'utf8');
}

const pkg = JSON.parse(backendFile('package.json')) as PackageJson;
const lock = Bun.JSONC.parse(backendFile('bun.lock')) as BunLock;

function lockedVersion(name: string): string | undefined {
  const entry = lock.packages[name];
  return entry?.[0].slice(name.length + 1);
}

describe('the ARM64 musl Biome fallback', () => {
  test('check:musl scripts run the musl binary through the run-time resolver', () => {
    for (const script of MUSL_SCRIPTS) {
      expect(pkg.scripts[script], script).toStartWith(MUSL_RUNNER);
    }
  });

  test('the musl binary is a direct devDependency on the same range as Biome', () => {
    expect(pkg.devDependencies?.[BIOME]).toBeDefined();
    expect(
      pkg.devDependencies?.[MUSL_BIOME],
      'Bun skips an optional dependency whose libc differs from the host, so only a direct devDependency installs the musl binary on a glibc arm64 host'
    ).toBe(pkg.devDependencies?.[BIOME]);
    expect(pkg.optionalDependencies?.[MUSL_BIOME]).toBeUndefined();
    expect(pkg.dependencies?.[MUSL_BIOME]).toBeUndefined();
  });

  test('the lockfile installs the arm64 musl build of the locked Biome version', () => {
    expect(lock.workspaces['']?.devDependencies?.[MUSL_BIOME]).toBe(
      pkg.devDependencies?.[MUSL_BIOME]
    );
    expect(lockedVersion(MUSL_BIOME)).toBe(lockedVersion(BIOME));
    expect(lock.packages[MUSL_BIOME]?.[2]).toMatchObject({
      os: 'linux',
      cpu: 'arm64',
      libc: 'musl',
    });
  });

  test('biome.json names the schema of the locked Biome version', () => {
    const schema = (JSON.parse(backendFile('biome.json')) as { $schema: string }).$schema;
    expect(schema).toBe(`https://biomejs.dev/schemas/${lockedVersion(BIOME)}/schema.json`);
  });
});

const fixtureRoots: string[] = [];

function fixtureBackend(musl?: { manifest: Record<string, unknown>; files: string[] }): string {
  const root = mkdtempSync(join(tmpdir(), 'musl-biome-'));
  fixtureRoots.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ devDependencies: { [MUSL_BIOME]: FIXTURE_RANGE } })
  );
  if (!musl) return root;
  const packageDir = join(root, 'node_modules', MUSL_BIOME);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify(musl.manifest));
  for (const file of musl.files) {
    const path = join(packageDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    chmodSync(path, 0o755);
  }
  return root;
}

function packageDir(root: string): string {
  return join(root, 'node_modules', MUSL_BIOME);
}

describe('resolveMuslBiome', () => {
  afterEach(() => {
    for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('resolves a root-level bin entry against the package directory', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12', bin: { biome: 'biome' } },
      files: ['biome'],
    });
    expect(resolveMuslBiome(root)).toBe(join(packageDir(root), 'biome'));
  });

  test('resolves a nested bin path against the package directory', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12', bin: 'bin/nested/biome' },
      files: ['bin/nested/biome'],
    });
    expect(resolveMuslBiome(root)).toBe(join(packageDir(root), 'bin', 'nested', 'biome'));
  });

  test('uses the single executable the package ships when it has no bin field', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12' },
      files: ['biome'],
    });
    expect(resolveMuslBiome(root)).toBe(join(packageDir(root), 'biome'));
  });

  test('fails naming the package and declared version when it is not installed', () => {
    const root = fixtureBackend();
    expect(() => resolveMuslBiome(root)).toThrow(`${MUSL_BIOME}@${FIXTURE_RANGE} is not installed`);
  });

  test('fails naming the package and version when it declares no executable', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12' },
      files: [],
    });
    expect(() => resolveMuslBiome(root)).toThrow(`${MUSL_BIOME}@2.6.12 declares no executable`);
  });

  test('fails when the declared bin is missing from the package', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12', bin: 'biome' },
      files: [],
    });
    expect(() => resolveMuslBiome(root)).toThrow(
      `${MUSL_BIOME}@2.6.12 declares biome, which is missing`
    );
  });

  function runRunner(root: string): { exitCode: number | null; stdout: string; stderr: string } {
    mkdirSync(join(root, 'scripts'));
    writeFileSync(
      join(root, 'scripts', 'musl-biome.ts'),
      readFileSync(join(BACKEND_ROOT, 'scripts', 'musl-biome.ts'))
    );
    const result = Bun.spawnSync(['bun', join(root, 'scripts', 'musl-biome.ts'), 'check', 'src/'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  }

  test('the runner exits non-zero with the message when the package is missing', () => {
    const result = runRunner(fixtureBackend());
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(`${MUSL_BIOME}@${FIXTURE_RANGE} is not installed`);
  });

  test('the runner passes its arguments to the resolved binary and keeps its exit code', () => {
    const root = fixtureBackend({
      manifest: { name: MUSL_BIOME, version: '2.6.12', bin: 'biome' },
      files: ['biome'],
    });
    writeFileSync(join(packageDir(root), 'biome'), '#!/bin/sh\necho "$@"\nexit 3\n');
    const result = runRunner(root);
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('check src/\n');
  });
});
