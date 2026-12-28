import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  ACCOUNT_AUDITED_ROUTES,
  AUDIT_ACTIONS,
  AUDITED_ROUTES,
  SYSTEM_AUDIT_ACTIONS,
  UNAUDITED_ADMIN_WRITES,
} from '../../api/audit/audit-log';
import { app } from '../../app';
import { PERMISSION_REGISTRY } from '../registry';
import { ROLE_TEMPLATES } from '../roles';
import {
  describeStale,
  describeUnmapped,
  findRouteMapGaps,
  ROUTE_MAP_FILE,
  routeKeys,
} from '../route-contract';
import { isPublicRule, ROUTE_PERMISSIONS, rulePermissions } from '../route-map';

describe('route map contract', () => {
  const gaps = findRouteMapGaps(app, ROUTE_PERMISSIONS);

  test('every route mounted in app.ts has a permission or a public reason', () => {
    expect(gaps.unmapped, describeUnmapped(gaps.unmapped)).toEqual([]);
  });

  test('every route-map entry matches a real route', () => {
    expect(gaps.stale, describeStale(gaps.stale)).toEqual([]);
  });

  test('every mapped permission is declared in the registry', () => {
    const unknown = Object.entries(ROUTE_PERMISSIONS).filter(
      ([, rule]) => !rulePermissions(rule).every((id) => PERMISSION_REGISTRY.has(id))
    );
    expect(unknown).toEqual([]);
  });

  test('every public route gives a reason', () => {
    const blank = Object.entries(ROUTE_PERMISSIONS).filter(
      ([, rule]) => isPublicRule(rule) && rule.public.trim() === ''
    );
    expect(blank).toEqual([]);
  });

  test('Demo holds the permission behind sign-out and session refresh', () => {
    const demo = ROLE_TEMPLATES.find((t) => t.key === 'demo')?.permissions ?? [];
    for (const key of ['POST /api/v1/auth/logout', 'POST /api/v1/auth/refresh']) {
      const rule = ROUTE_PERMISSIONS[key];
      expect(typeof rule === 'string' && demo.includes(rule), key).toBe(true);
    }
  });

  test('the capabilities endpoint is part of the map', () => {
    expect(ROUTE_PERMISSIONS['GET /api/v1/auth/capabilities']).toBe('account.profile.read');
  });
});

describe('admin writes and the audit log', () => {
  const adminWrites = Object.entries(ROUTE_PERMISSIONS)
    .filter(([key]) => !key.startsWith('GET '))
    .filter(
      ([, rule]) =>
        rule === 'account.roles.manage' ||
        rulePermissions(rule).some((permission) => permission.startsWith('server.'))
    )
    .map(([key]) => key);

  test('every admin write records an audit row or says why it does not', () => {
    const unlisted = adminWrites.filter(
      (key) => !(key in AUDITED_ROUTES) && !(key in UNAUDITED_ADMIN_WRITES)
    );
    expect(
      unlisted,
      'Add these to AUDITED_ROUTES in api/audit/audit-log.ts and record the action, or to UNAUDITED_ADMIN_WRITES with a reason'
    ).toEqual([]);
  });

  test('every audited or exempt route is a mapped admin write', () => {
    const listed = [...Object.keys(AUDITED_ROUTES), ...Object.keys(UNAUDITED_ADMIN_WRITES)];
    expect(listed.filter((key) => !adminWrites.includes(key))).toEqual([]);
    expect(Object.values(UNAUDITED_ADMIN_WRITES).filter((reason) => !reason.trim())).toEqual([]);
  });

  test('every account-audited route is a mapped write the account makes for itself', () => {
    const keys = Object.keys(ACCOUNT_AUDITED_ROUTES);
    expect(keys.filter((key) => !(key in ROUTE_PERMISSIONS) || key.startsWith('GET '))).toEqual([]);
    expect(keys.filter((key) => adminWrites.includes(key))).toEqual([]);
  });

  test('every route-recorded action has a test that checks its row', () => {
    const dirs = [
      '../../api/audit/__tests__',
      '../../api/admin/__tests__',
      '../../api/auth/__tests__',
      '../../api/signup/__tests__',
    ].map((dir) => join(import.meta.dir, dir));
    const sources = dirs
      .flatMap((dir) => readdirSync(dir).map((name) => join(dir, name)))
      .filter((path) => path.endsWith('.test.ts'))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n');
    const recorded = [...Object.values(AUDITED_ROUTES), ...Object.values(ACCOUNT_AUDITED_ROUTES)];
    const untested = [...new Set(recorded.flat())].filter(
      (action) => !sources.includes(`'${action}'`)
    );
    expect(untested).toEqual([]);
  });

  test('every audit action comes from a route or from the system', () => {
    const used = new Set([
      ...Object.values(AUDITED_ROUTES).flat(),
      ...Object.values(ACCOUNT_AUDITED_ROUTES).flat(),
      ...SYSTEM_AUDIT_ACTIONS,
    ]);
    expect(AUDIT_ACTIONS.filter((action) => !used.has(action))).toEqual([]);
  });
});

describe('route map kit', () => {
  function probeApp(): Hono {
    const child = new Hono();
    child.use('*', async (_c, next) => next());
    child.get('/items', (c) => c.text('ok'));
    child.post('/items/:id/archive', (c) => c.text('ok'));
    const root = new Hono();
    root.get('/health', (c) => c.text('ok'));
    root.route('/api/v1/things', child);
    return root;
  }

  test('lists mounted routes with full paths and skips middleware', () => {
    expect(routeKeys(probeApp())).toEqual([
      'GET /api/v1/things/items',
      'GET /health',
      'POST /api/v1/things/items/:id/archive',
    ]);
  });

  test('catches a deliberately unmapped route and says how to fix it', () => {
    const gaps = findRouteMapGaps(probeApp(), {
      'GET /health': { public: 'probe' },
      'GET /api/v1/things/items': 'vehicle.read',
    });
    expect(gaps.unmapped).toEqual(['POST /api/v1/things/items/:id/archive']);
    const message = describeUnmapped(gaps.unmapped);
    expect(message).toContain('POST /api/v1/things/items/:id/archive');
    expect(message).toContain(ROUTE_MAP_FILE);
    expect(message).toContain('public');
  });

  test('catches an entry that matches no route', () => {
    const gaps = findRouteMapGaps(probeApp(), {
      'GET /health': { public: 'probe' },
      'GET /api/v1/things/items': 'vehicle.read',
      'POST /api/v1/things/items/:id/archive': 'vehicle.write',
      'DELETE /api/v1/things/items/:id': 'vehicle.delete',
    });
    expect(gaps.unmapped).toEqual([]);
    expect(gaps.stale).toEqual(['DELETE /api/v1/things/items/:id']);
    expect(describeStale(gaps.stale)).toContain('DELETE /api/v1/things/items/:id');
  });
});
