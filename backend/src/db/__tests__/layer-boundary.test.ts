import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ratchet } from '../../test-helpers/debt-ratchet';

const BACKEND_ROOT = join(import.meta.dir, '../../..');
const DB_DIR = 'src/db';
const HIGHER_LAYERS = [
  'src/api/',
  'src/permissions/',
  'src/app-context',
  'src/boot',
  'src/scripts/',
];
const STORAGE_REGISTRY = 'src/api/providers/domains/storage/registry.ts';
const LAZY_IMPORT_FREE = [
  'src/api/sync/backup.ts',
  'src/api/sync/backup-orchestrator.ts',
  'src/api/sync/restore.ts',
  'src/api/providers/services/google-sheets-service.ts',
  STORAGE_REGISTRY,
];
const PRODUCTION_ROOT = 'src';
const SKIPPED_DIRS = ['__tests__', 'test-helpers'];
const NEW_PROXY = /\bnew\s+Proxy\b/;
const TYPE_ONLY_SPECIFIER =
  /\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\{[^}]*\btype\s[^}]*\}\s*from\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const transpiler = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: true });

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(BACKEND_ROOT, dir))) {
    const path = posix.join(dir, entry);
    if (statSync(join(BACKEND_ROOT, path)).isDirectory()) {
      if (!SKIPPED_DIRS.includes(entry)) out.push(...sourcesUnder(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

function importsOf(path: string, code: string) {
  return transpiler.scanImports(code.replace(/^#![^\n]*/, '')).map(({ path: spec, kind }) => ({
    kind,
    target: resolved(path, spec),
  }));
}

function resolved(path: string, spec: string): string {
  return spec.startsWith('.') ? posix.join(posix.dirname(path), spec) : spec;
}

function typeOnlyTargets(path: string, code: string): string[] {
  return [...code.matchAll(TYPE_ONLY_SPECIFIER)].map((match) =>
    resolved(path, match[1] ?? match[2] ?? match[3] ?? '')
  );
}

function layerCrossings(files: Map<string, string>): string[] {
  return [...files].flatMap(([path, code]) => {
    const targets = new Set([
      ...importsOf(path, code).map(({ target }) => target),
      ...typeOnlyTargets(path, code),
    ]);
    return [...targets]
      .filter((target) => HIGHER_LAYERS.some((layer) => target.startsWith(layer)))
      .map((target) => `${path} -> ${target}`);
  });
}

function lazyImports(files: Map<string, string>): string[] {
  return [...files].flatMap(([path, code]) =>
    importsOf(path, code)
      .filter(({ kind }) => kind === 'dynamic-import')
      .map(({ target }) => `${path} -> import(${target})`)
  );
}

function proxies(files: Map<string, string>): string[] {
  return [...files].filter(([, code]) => NEW_PROXY.test(code)).map(([path]) => path);
}

function live(paths: string[]): Map<string, string> {
  return new Map(paths.map((path) => [path, readFileSync(join(BACKEND_ROOT, path), 'utf-8')]));
}

ratchet({
  name: 'db/ imports nothing from api/, permissions/ or the app wiring above them',
  tolerated: [],
  guidance:
    'The database layer sits below api/, permissions/, app-context, src/boot.ts and scripts/. Move ' +
    'app setup or a command that needs them up to src/boot.ts or src/scripts/, or pass the ' +
    'dependency in. These db/ files import a higher layer:',
  scan: () => layerCrossings(live(sourcesUnder(DB_DIR))),
  probe: () => {
    expect(
      layerCrossings(
        new Map([
          [
            'src/db/x.ts',
            "import { a } from '../api/a/b';\nimport { g } from '../permissions/grants';\nimport { c } from '../app-context';\nimport { b } from '../boot';\nimport { s } from './schema';\nimport { m } from './boot';\nimport type { T } from '../api/t';\nexport const x = [a, g, c, b, s, m] as T;",
          ],
          [
            'src/db/types.ts',
            "import type { R } from '../permissions/roles';\nimport { type U, v } from '../api/u';\nimport {\n  type W,\n} from '../api/w';\nexport type { P } from '../api/p';\nexport type * from '../permissions/all';\nimport type { S } from './schema';\nexport type Q = import('../app-context').Q;\nexport const y = (r: R, u: U, w: W, s: S) => [r, u, w, s, v];",
          ],
        ])
      )
    ).toEqual([
      'src/db/x.ts -> src/api/a/b',
      'src/db/x.ts -> src/permissions/grants',
      'src/db/x.ts -> src/app-context',
      'src/db/x.ts -> src/boot',
      'src/db/x.ts -> src/api/t',
      'src/db/types.ts -> src/api/u',
      'src/db/types.ts -> src/permissions/roles',
      'src/db/types.ts -> src/api/w',
      'src/db/types.ts -> src/api/p',
      'src/db/types.ts -> src/permissions/all',
      'src/db/types.ts -> src/app-context',
    ]);
    expect(sourcesUnder(DB_DIR)).toContain('src/db/connection.ts');
    expect(sourcesUnder(DB_DIR).some((path) => path.includes('__tests__'))).toBe(false);
  },
});

ratchet({
  name: 'no lazy import() in the database layer or the backup service',
  tolerated: [],
  guidance:
    'A lazy import() here hides an import cycle. Break the cycle with a static import instead:',
  scan: () => lazyImports(live([...sourcesUnder(DB_DIR), ...LAZY_IMPORT_FREE])),
  probe: () => {
    expect(
      lazyImports(
        new Map([
          [
            'src/api/sync/x.ts',
            "import { a } from './a';\nexport const x = async () => [a, (await import('../../db/schema')).users];",
          ],
        ])
      )
    ).toEqual(['src/api/sync/x.ts -> import(src/db/schema)']);
  },
});

ratchet({
  name: 'no Proxy defers opening the database in production code',
  tolerated: [],
  guidance:
    'A Proxy that forwards to a lazily built object hides when the database opens. Export the ' +
    'getter and call it where the object is used. These production files build a Proxy:',
  scan: () => proxies(live(sourcesUnder(PRODUCTION_ROOT))),
  probe: () => {
    expect(
      proxies(
        new Map([
          [
            'src/api/x.ts',
            'export const r: R = new Proxy({} as R, { get: (_t, p) => Reflect.get(getR(), p) });',
          ],
          ['src/api/y.ts', 'export const r = () => getR();'],
        ])
      )
    ).toEqual(['src/api/x.ts']);
    expect(sourcesUnder(PRODUCTION_ROOT)).toContain(STORAGE_REGISTRY);
    expect(sourcesUnder(PRODUCTION_ROOT)).not.toContain('src/test-helpers/http-client.ts');
  },
});

describe('the server entrypoint', () => {
  const index = readFileSync(join(BACKEND_ROOT, 'src/index.ts'), 'utf-8');

  test('finishes the app setup in src/boot.ts only after the migrations succeed', () => {
    expect(importsOf('src/index.ts', index).map(({ target }) => target)).toContain('src/boot');
    expect(index).toContain('await finishSetup(await runMigrations());');
  });
});
