import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countRatchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');

const ROUTE_QUERY =
  /\)\s*\.from\(|\b(?:\w*[dD]b|tx|write)\s*\.(?:insert|update|delete)\(|\brawAll\(/g;

const TOLERATED: Record<string, number> = {
  'api/audit/audit-routes.ts': 1,
  'api/auth/routes.ts': 18,
  'api/auth/session-routes.ts': 5,
  'api/calendar/routes.ts': 7,
  'api/providers/routes.ts': 7,
  'api/settings/routes.ts': 2,
  'api/shares/routes.ts': 5,
  'api/signup/routes.ts': 3,
  'api/sync/routes.ts': 2,
  'api/vehicles/routes.ts': 7,
};

function routeFiles(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (['__tests__', 'test-helpers', 'node_modules'].includes(entry)) continue;
      out.push(...routeFiles(full));
    } else if (entry === 'routes.ts' || entry.endsWith('-routes.ts')) {
      out.push(full);
    }
  }
  return out;
}

function routeQueries(src: string): number {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
  return code.match(ROUTE_QUERY)?.length ?? 0;
}

countRatchet({
  name: 'Route files leave Drizzle queries to repositories',
  tolerated: TOLERATED,
  guidance:
    'Move the query into the feature repository (a class on repos() or functions taking ' +
    'db: AppHandle, so they also run inside a transaction) and call it from the route. ' +
    'New or grown sites:',
  scan: () => {
    const counts = new Map<string, number>();
    for (const file of routeFiles()) {
      const n = routeQueries(readFileSync(file, 'utf-8'));
      if (n > 0) counts.set(relative(SRC_ROOT, file), n);
    }
    return counts;
  },
  probe: () => {
    expect(routeQueries('await db.select().from(users).where(x);')).toBe(1);
    expect(routeQueries('await tx\n  .select({ id: users.id })\n  .from(users);')).toBe(1);
    expect(routeQueries('await tx.insert(users).values(v);')).toBe(1);
    expect(routeQueries('await appContext()\n  .asyncDb.update(users).set(v);')).toBe(1);
    expect(routeQueries('await write.delete(roles).where(w);')).toBe(1);
    expect(routeQueries('await rawAll(db, sql`select 1`);')).toBe(1);
    expect(routeQueries("routes.delete('/:id', handler);")).toBe(0);
    expect(routeQueries('Array.from(rows); store.delete(key); hasher.update(token);')).toBe(0);
    expect(routeQueries('await repos().expenses.delete(id); repo.update(id, v);')).toBe(0);
    expect(routeQueries('// await db.insert(users)\n/* tx.delete(users) */')).toBe(0);
  },
});
