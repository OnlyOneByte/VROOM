import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const API_ROOT = join(import.meta.dir, '../..');
const DOMAINS = ['auth', 'signup', 'roles'];

const EXPECTED_ROUTE_FILES = [
  'auth/account-event-routes.ts',
  'auth/routes.ts',
  'auth/session-routes.ts',
  'roles/routes.ts',
  'signup/routes.ts',
];

const IMPORT_STATEMENT = /^import\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/gm;
const HANDLE_QUERY =
  /\b(?:tx|db|asyncDb|write|inner)\s*\.\s*(?:select|selectDistinct|insert|update|delete|execute)\s*\(/;
const CONTEXT_QUERY =
  /appContext\(\)\s*\.\s*asyncDb\s*\.\s*(?:select|selectDistinct|insert|update|delete|execute)\s*\(/;

function routeFiles(): string[] {
  return DOMAINS.flatMap((domain) =>
    readdirSync(join(API_ROOT, domain))
      .filter((entry) => entry.endsWith('.ts') && !entry.includes('.test.'))
      .map((entry) => `${domain}/${entry}`)
      .filter((rel) => readFileSync(join(API_ROOT, rel), 'utf-8').includes('new Hono('))
  ).sort();
}

function isTypeOnly(bindings: string): boolean {
  const named = bindings.match(/^\{([\s\S]*)\}$/);
  if (!named?.[1]) return false;
  return named[1]
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => part.startsWith('type '));
}

function queryFindings(src: string): string[] {
  const findings: string[] = [];
  for (const [, typeKeyword, bindings = '', source = ''] of src.matchAll(IMPORT_STATEMENT)) {
    const typeOnly = typeKeyword !== undefined || isTypeOnly(bindings.trim());
    if (source === 'drizzle-orm' && !typeOnly) findings.push('imports drizzle-orm');
    if (/\/db\/schema$/.test(source) && !typeOnly) findings.push('imports table values');
    if (/\/db\/dialect(?:\/|$)/.test(source)) findings.push('imports the SQL dialect');
  }
  if (HANDLE_QUERY.test(src) || CONTEXT_QUERY.test(src)) findings.push('runs a query');
  return findings;
}

describe('route files in auth, signup and roles run no queries of their own', () => {
  test('the detector flags query building and accepts type-only imports', () => {
    expect(queryFindings("import { and, eq } from 'drizzle-orm';")).toEqual([
      'imports drizzle-orm',
    ]);
    expect(queryFindings("import { users } from '../../db/schema';")).toEqual([
      'imports table values',
    ]);
    expect(queryFindings("import { rawAll } from '../../db/dialect/index';")).toEqual([
      'imports the SQL dialect',
    ]);
    expect(queryFindings('await tx.select().from(users);')).toEqual(['runs a query']);
    expect(queryFindings('await appContext().asyncDb.delete(sessions);')).toEqual(['runs a query']);
    expect(queryFindings('await write\n  .insert(roles)')).toEqual(['runs a query']);
    expect(queryFindings("import type { Role } from '../../db/schema';")).toEqual([]);
    expect(queryFindings("import { type serverInvites } from '../../db/schema';")).toEqual([]);
    expect(queryFindings("routes.delete('/x', h); oauthStateStore.delete(state);")).toEqual([]);
    expect(queryFindings('appContext().asyncDb.transaction(work);')).toEqual([]);
  });

  test('the route files found are the expected set', () => {
    expect(routeFiles()).toEqual(EXPECTED_ROUTE_FILES);
  });

  for (const rel of EXPECTED_ROUTE_FILES) {
    test(`${rel} leaves its queries to a repository`, () => {
      const path = join(API_ROOT, rel);
      expect(existsSync(path)).toBe(true);
      expect(queryFindings(readFileSync(path, 'utf-8'))).toEqual([]);
    });
  }

  test('the roles queries live in roles/repository.ts', async () => {
    const repository = await import('../../roles/repository');
    for (const name of ['permissionsOf', 'findRole', 'listRoles', 'holdersOf', 'peopleRows']) {
      expect(typeof (repository as Record<string, unknown>)[name]).toBe('function');
    }
  });
});
