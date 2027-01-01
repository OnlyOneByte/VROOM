FROM oven/bun:1.5.0 AS builder

WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun build src/index.ts src/scripts/rotate-provider-keys.ts src/scripts/recover-admin.ts --outdir ./dist --target bun --external tesseract.js --external @tesseract.js-data/eng

COPY <<'EOF' runtime-modules.js
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const UNBUNDLED = ['tesseract.js', '@tesseract.js-data/eng'];
const root = process.cwd();
const out = process.argv[2];

function locate(name, from) {
  for (let dir = from; dir.startsWith(root); dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
}

const packages = new Set();
const pending = UNBUNDLED.map((name) => ({ name, from: root, optional: false }));
while (pending.length > 0) {
  const { name, from, optional } = pending.pop();
  const dir = locate(name, from);
  if (!dir && optional) continue;
  if (!dir) throw new Error(`${name}, needed from ${relative(root, from) || '.'}, is not installed`);
  if (packages.has(dir)) continue;
  packages.add(dir);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const optionals = manifest.optionalDependencies ?? {};
  for (const dep of Object.keys({ ...manifest.dependencies, ...optionals })) {
    pending.push({ name: dep, from: dir, optional: dep in optionals });
  }
}

for (const dir of packages) {
  const nested = join(dir, 'node_modules');
  cpSync(dir, join(out, relative(root, dir)), { recursive: true, filter: (path) => path !== nested });
}
console.log([...packages].map((dir) => relative(root, dir)).sort().join('\n'));
EOF
RUN bun runtime-modules.js runtime && \
    rm -f runtime/node_modules/tesseract.js-core/*.wasm.js && \
    rm -rf runtime/node_modules/@tesseract.js-data/eng/4.0.0

FROM oven/bun:1.5.0-alpine AS production

WORKDIR /app

RUN apk upgrade --no-cache && apk add --no-cache dumb-init

COPY --chown=bun:bun package.json ./

# dist/ bundles every dependency except the tesseract.js closure, which loads its worker, core and model from node_modules.
COPY --from=builder /app/runtime/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/drizzle-pg ./drizzle-pg

RUN mkdir -p /app/data && chown -R bun:bun /app/data

# HOST must be reachable from outside the container and still cover loopback, which the HEALTHCHECK dials.
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    DATABASE_URL=/app/data/vroom.db

USER bun

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["bun", "-e", "fetch('http://localhost:3001/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"]

ENTRYPOINT ["dumb-init", "--"]

CMD ["bun", "run", "dist/index.js"]
