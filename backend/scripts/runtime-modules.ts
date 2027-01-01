import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const UNBUNDLED = ['tesseract.js', '@tesseract.js-data/eng'];

type Manifest = {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

type Pending = { name: string; from: string; optional: boolean };

function locate(root: string, name: string, from: string): string | undefined {
  for (let dir = from; dir.startsWith(root); dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  return undefined;
}

function closure(root: string): Set<string> {
  const packages = new Set<string>();
  const pending: Pending[] = UNBUNDLED.map((name) => ({ name, from: root, optional: false }));
  for (let next = pending.pop(); next; next = pending.pop()) {
    const dir = locate(root, next.name, next.from);
    if (!dir && next.optional) continue;
    if (!dir) {
      throw new Error(
        `${next.name}, needed from ${relative(root, next.from) || '.'}, is not installed`
      );
    }
    if (packages.has(dir)) continue;
    packages.add(dir);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
    const optionals = manifest.optionalDependencies ?? {};
    for (const dep of Object.keys({ ...manifest.dependencies, ...optionals })) {
      pending.push({ name: dep, from: dir, optional: dep in optionals });
    }
  }
  return packages;
}

const root = process.cwd();
const out = process.argv[2];
if (!out) throw new Error('usage: bun scripts/runtime-modules.ts <new output directory>');
const packages = closure(root);
mkdirSync(out);
for (const dir of packages) {
  const nested = join(dir, 'node_modules');
  cpSync(dir, join(out, relative(root, dir)), {
    recursive: true,
    filter: (path) => path !== nested,
  });
}
console.log(
  [...packages]
    .map((dir) => relative(root, dir))
    .sort()
    .join('\n')
);
