import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIOME = '@biomejs/biome';
const MUSL_BIOME = '@biomejs/cli-linux-arm64-musl';
const MUSL_SCRIPTS = ['check:musl', 'check:musl:fix'];
const MUSL_BINARY = `./node_modules/${MUSL_BIOME}/biome `;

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
  test('check:musl scripts run the musl binary', () => {
    for (const script of MUSL_SCRIPTS) {
      expect(pkg.scripts[script], script).toStartWith(MUSL_BINARY);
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
