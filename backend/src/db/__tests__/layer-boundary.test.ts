import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ratchet } from '../../test-helpers/debt-ratchet';

const BACKEND_ROOT = join(import.meta.dir, '../../..');
const DB_DIR = 'src/db';
const HIGHER_LAYERS = ['src/api/', 'src/permissions/'];
const LAZY_IMPORT_FREE = ['src/api/sync/backup.ts', 'src/api/sync/backup-orchestrator.ts'];

const DB_LAYER_DEBT = [
  'src/db/boot.ts -> src/api/auth/session-id',
  'src/db/boot.ts -> src/api/signup/store',
  'src/db/boot.ts -> src/permissions/grants',
  'src/db/postgres-move-smoke.ts -> src/api/auth/routes',
  'src/db/postgres-move-smoke.ts -> src/api/auth/session-id',
  'src/db/seed.ts -> src/api/drivers/repository',
  'src/db/seed.ts -> src/api/expenses/updated-at',
  'src/db/seed.ts -> src/api/insurance/hooks',
  'src/db/seed.ts -> src/permissions/grants',
];

const transpiler = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: true });

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(BACKEND_ROOT, dir))) {
    const path = posix.join(dir, entry);
    if (statSync(join(BACKEND_ROOT, path)).isDirectory()) {
      if (entry !== '__tests__') out.push(...sourcesUnder(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

function importsOf(path: string, code: string) {
  return transpiler.scanImports(code.replace(/^#![^\n]*/, '')).map(({ path: spec, kind }) => ({
    kind,
    target: spec.startsWith('.') ? posix.join(posix.dirname(path), spec) : spec,
  }));
}

function layerCrossings(files: Map<string, string>): string[] {
  return [...files].flatMap(([path, code]) =>
    importsOf(path, code)
      .filter(({ target }) => HIGHER_LAYERS.some((layer) => target.startsWith(layer)))
      .map(({ target }) => `${path} -> ${target}`)
  );
}

function lazyImports(files: Map<string, string>): string[] {
  return [...files].flatMap(([path, code]) =>
    importsOf(path, code)
      .filter(({ kind }) => kind === 'dynamic-import')
      .map(({ target }) => `${path} -> import(${target})`)
  );
}

function live(paths: string[]): Map<string, string> {
  return new Map(paths.map((path) => [path, readFileSync(join(BACKEND_ROOT, path), 'utf-8')]));
}

ratchet({
  name: 'db/ imports nothing from api/ or permissions/',
  tolerated: DB_LAYER_DEBT,
  guidance:
    'The database layer sits below api/ and permissions/. Move app setup that needs them into ' +
    'app-level boot code, or pass the dependency in. These db/ files import a higher layer:',
  scan: () => layerCrossings(live(sourcesUnder(DB_DIR))),
  probe: () => {
    expect(
      layerCrossings(
        new Map([
          [
            'src/db/x.ts',
            "import { a } from '../api/a/b';\nimport { g } from '../permissions/grants';\nimport { s } from './schema';\nimport type { T } from '../api/t';\nexport const x = [a, g, s] as T;",
          ],
        ])
      )
    ).toEqual(['src/db/x.ts -> src/api/a/b', 'src/db/x.ts -> src/permissions/grants']);
    expect(sourcesUnder(DB_DIR)).toContain('src/db/boot.ts');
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
