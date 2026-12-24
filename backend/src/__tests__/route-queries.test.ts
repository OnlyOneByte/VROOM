import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countRatchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');

const ROUTE_QUERY = new RegExp(
  [
    String.raw`\)\s*\.from\(`,
    String.raw`\b(?:\w*[dD]b|tx|trx|write|inner)\s*\.(?:insert|update|delete|execute|run|all|get)\(`,
    String.raw`\.(?:insert|update|delete)\(\s*[A-Za-z_$][\w$]*\s*\)\s*\.(?:values|set|where|returning|onConflictDoNothing|onConflictDoUpdate)\(`,
    String.raw`\.\$count\(`,
    String.raw`\.query\.\w+\.find(?:First|Many)\(`,
    String.raw`\brawAll\s*(?:<[^;]*?>)?\s*\(`,
  ].join('|'),
  'g'
);

const THIS_FILE = 'backend/src/__tests__/route-queries.test.ts';

const TOLERATED: Record<string, number> = {
  'api/audit/audit-routes.ts': 1,
  'api/auth/routes.ts': 14,
  'api/auth/session-routes.ts': 5,
  'api/calendar/routes.ts': 6,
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
    expect(routeQueries('await rawAll<PeopleRow>(db, query);')).toBe(1);
    expect(routeQueries('await rawAll<{ ids: Array<string> }>(\n  db,\n  query\n);')).toBe(1);
    expect(
      routeQueries(
        'await appContext().asyncDb.transaction((inner) => inner.insert(users).values(v));'
      )
    ).toBe(1);
    expect(routeQueries('await client.update(users).set(v).where(w).returning();')).toBe(1);
    expect(routeQueries('await session\n  .insert(users)\n  .values(v);')).toBe(1);
    expect(routeQueries('await trx.delete(users);')).toBe(1);
    expect(routeQueries('await db.$count(users); await conn.$count(users, w);')).toBe(2);
    expect(routeQueries('await db.query.users.findFirst({ where });')).toBe(1);
    expect(routeQueries('await db.execute(sql`select 1`); await tx.run(q);')).toBe(2);
    expect(routeQueries('await tx.insert(users).values(v).returning();')).toBe(1);
    expect(routeQueries("routes.delete('/:id', handler);")).toBe(0);
    expect(routeQueries('Array.from(rows); store.delete(key); hasher.update(token);')).toBe(0);
    expect(routeQueries('await repos().expenses.delete(id); repo.update(id, v);')).toBe(0);
    expect(routeQueries("hasher.update(token).digest('hex'); c.get('user');")).toBe(0);
    expect(routeQueries('await repo.findOverride(tx, key); orchestrator.execute(job);')).toBe(0);
    expect(routeQueries('await rawAllRows(db, q); appContext().asyncDb.transaction(work);')).toBe(
      0
    );
    expect(routeQueries('// await db.insert(users)\n/* tx.delete(users) */')).toBe(0);
  },
});

function toleratedIn(source: string): Record<string, number> {
  const block = /const TOLERATED: Record<string, number> = \{([^}]*)\};/.exec(source);
  if (!block?.[1]) throw new Error('no TOLERATED block in the route-query ratchet');
  const entries: Record<string, number> = {};
  for (const [, file, count] of block[1].matchAll(/'([^']+)':\s*(\d+)/g)) {
    if (file && count) entries[file] = Number(count);
  }
  return entries;
}

function raisedSince(base: Record<string, number>, head: Record<string, number>): string[] {
  return Object.entries(head)
    .filter(([file, count]) => count > (base[file] ?? 0))
    .map(([file, count]) => `${file}: ${base[file] ?? 0} -> ${count}`)
    .sort();
}

function git(args: string[]) {
  return Bun.spawnSync(['git', ...args]);
}

function toleratedAt(ref: string): Record<string, number> | null {
  if (git(['cat-file', '-e', `${ref}^{commit}`]).exitCode !== 0) {
    throw new Error(`the base revision ${ref} is not in this checkout`);
  }
  if (git(['cat-file', '-e', `${ref}:${THIS_FILE}`]).exitCode !== 0) return null;
  return toleratedIn(git(['show', `${ref}:${THIS_FILE}`]).stdout.toString());
}

const PULL_REQUEST_EVENTS = new Set(['pull_request', 'merge_group']);

function baseRefFrom(env: Record<string, string | undefined>): string | undefined {
  if (env.ROUTE_QUERY_BASELINE_REF) return env.ROUTE_QUERY_BASELINE_REF;
  if (!PULL_REQUEST_EVENTS.has(env.GITHUB_EVENT_NAME ?? '')) return undefined;
  return env.CYCLE_BASELINE_REF || undefined;
}

const BASE_REF = baseRefFrom(process.env);

describe('the route-query allowances only go down against the base revision', () => {
  test('a raised or added allowance is reported; lowered and removed ones are not', () => {
    const base = { 'api/a/routes.ts': 3, 'api/b/routes.ts': 2, 'api/c/routes.ts': 1 };
    expect(raisedSince(base, { 'api/a/routes.ts': 2, 'api/b/routes.ts': 2 })).toEqual([]);
    expect(raisedSince(base, { ...base, 'api/b/routes.ts': 3, 'api/d/routes.ts': 1 })).toEqual([
      'api/b/routes.ts: 2 -> 3',
      'api/d/routes.ts: 0 -> 1',
    ]);
  });

  test('the allowances are read from this file as it is committed', () => {
    expect(toleratedIn(readFileSync(import.meta.path, 'utf-8'))).toEqual(TOLERATED);
    expect(() => toleratedIn('const OTHER = {};')).toThrow('no TOLERATED block');
  });

  test('the cycle-step base is used only on pull requests and the merge queue', () => {
    const ref = 'abc123';
    expect(baseRefFrom({ GITHUB_EVENT_NAME: 'pull_request', CYCLE_BASELINE_REF: ref })).toBe(ref);
    expect(baseRefFrom({ GITHUB_EVENT_NAME: 'merge_group', CYCLE_BASELINE_REF: ref })).toBe(ref);
    expect(baseRefFrom({ GITHUB_EVENT_NAME: 'push', CYCLE_BASELINE_REF: ref })).toBeUndefined();
    expect(baseRefFrom({ CYCLE_BASELINE_REF: ref })).toBeUndefined();
    expect(
      baseRefFrom({ GITHUB_EVENT_NAME: 'pull_request', CYCLE_BASELINE_REF: '' })
    ).toBeUndefined();
    expect(baseRefFrom({ GITHUB_EVENT_NAME: 'push', ROUTE_QUERY_BASELINE_REF: ref })).toBe(ref);
    expect(baseRefFrom({})).toBeUndefined();
  });

  test.skipIf(Bun.which('git') === null)('a base revision this checkout lacks fails', () => {
    expect(() => toleratedAt('0123456789abcdef0123456789abcdef01234567')).toThrow(
      'is not in this checkout'
    );
  });

  test.skipIf(!BASE_REF)(
    `no allowance is raised or added since the base revision${BASE_REF ? '' : ' (no base revision: set ROUTE_QUERY_BASELINE_REF)'}`,
    () => {
      const base = toleratedAt(BASE_REF ?? '');
      const raised = base ? raisedSince(base, TOLERATED) : [];
      expect(
        raised,
        `Route-query allowances only go down. Move these queries into a repository instead:\n${raised.join('\n')}`
      ).toEqual([]);
    }
  );
});
