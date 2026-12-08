import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Session } from 'lucia';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { sessions, users } from '../../../db/schema';
import { loadingResolverFor } from '../../../permissions/grants';
import { DEFERRED_SESSION_ROUTES } from '../../../permissions/route-guard';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { DEMO_USER_ID, prepareDemoGarage } from '../demo';
import { storedSessionId } from '../session-id';
import { setSessionCookie } from '../utils';

const demoConfig = CONFIG.demo as { enabled: boolean };
let ctx: TestApp;
let visitor = 0;

async function startDemo(ip = `198.51.100.${++visitor}`): Promise<Response> {
  return await ctx.app.request(
    '/api/v1/auth/demo',
    { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } },
    socketFrom(ip)
  );
}

async function send(
  cookie: string,
  method: string,
  path: string,
  body?: unknown
): Promise<Response> {
  const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin', Cookie: cookie };
  if (body === undefined) return await ctx.app.request(path, { method, headers });
  headers['Content-Type'] = 'application/json';
  return await ctx.app.request(path, { method, headers, body: JSON.stringify(body) });
}

async function demoCookie(): Promise<string> {
  const res = await startDemo();
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const maxAge = Number(/Max-Age=(\d+)/i.exec(setCookie)?.[1]);
  expect(maxAge).toBeLessThanOrEqual(CONFIG.demo.sessionDuration / 1000);
  return setCookie.split(';')[0];
}

const TABLES_SQL = ON_POSTGRES
  ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'sessions'"
  : "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('__drizzle_migrations', 'sessions')";

async function rowCounts(): Promise<Record<string, number>> {
  const counts: [string, number][] = [];
  for (const { name } of await ctx.sql.all<{ name: string }>(TABLES_SQL)) {
    const row = await ctx.sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`);
    counts.push([name, Number(row?.n)]);
  }
  return Object.fromEntries(counts);
}

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  demoConfig.enabled = false;
});

describe('demo garage, off by default', () => {
  test('the setting is off unless DEMO_MODE turns it on', () => {
    expect(CONFIG.demo.enabled).toBe(false);
  });

  test('reports itself unavailable and refuses to start a session', async () => {
    await prepareDemoGarage();
    const status = await json<{ data: { available: boolean } }>(
      await ctx.anon('GET', '/api/v1/auth/demo')
    );
    expect(status.data.available).toBe(false);
    expect((await startDemo()).status).toBe(404);
    expect(
      await appContext().asyncDb.select().from(users).where(eq(users.id, DEMO_USER_ID))
    ).toEqual([]);
  });
});

describe('demo garage, on', () => {
  beforeEach(async () => {
    demoConfig.enabled = true;
    await prepareDemoGarage();
  });

  test('a visitor gets a short session on the seeded garage', async () => {
    expect(
      (await json<{ data: { available: boolean } }>(await ctx.anon('GET', '/api/v1/auth/demo')))
        .data.available
    ).toBe(true);
    const cookie = await demoCookie();
    const me = await json<{ data: { demo: boolean; session: { expiresAt: string } } }>(
      await send(cookie, 'GET', '/api/v1/auth/me')
    );
    expect(me.data.demo).toBe(true);
    expect(new Date(me.data.session.expiresAt).getTime()).toBeLessThanOrEqual(
      Date.now() + CONFIG.demo.sessionDuration
    );
    const vehicles = await json<{ data: { nickname: string }[] }>(
      await send(cookie, 'GET', '/api/v1/vehicles')
    );
    expect(vehicles.data.map((v) => v.nickname).sort()).toEqual(['Daily Driver', 'Weekend Car']);
  });

  test('the weekend car shows a two-driver car-share example, read-only', async () => {
    const cookie = await demoCookie();
    const vehicles = await json<{
      data: { id: string; nickname: string; carShareEnabled: boolean }[];
    }>(await send(cookie, 'GET', '/api/v1/vehicles'));
    const weekend = vehicles.data.find((v) => v.nickname === 'Weekend Car');
    expect(weekend?.carShareEnabled).toBe(true);
    expect((weekend as unknown as { carShare: unknown }).carShare).toEqual({
      enabled: true,
      manage: false,
      record: false,
    });
    const base = `/api/v1/vehicles/${weekend?.id}/drivers`;
    const period = `?from=${new Date(Date.now() - 365 * 86_400_000).toISOString()}`;
    const stats = await json<{
      data: { drivers: { name: string; distance: { total: number } }[] };
    }>(await send(cookie, 'GET', `${base}/stats${period}`));
    expect(stats.data.drivers.map((d) => d.name).sort()).toEqual(['Demo Garage', 'Jamie']);
    expect(stats.data.drivers.every((d) => d.distance.total > 0)).toBe(true);
    const balances = await json<{
      data: { drivers: { name: string; paid: number }[]; transfers: { fromName: string }[] };
    }>(await send(cookie, 'GET', `${base}/balances${period}`));
    expect(balances.data.drivers.every((d) => d.paid > 0)).toBe(true);
    expect(balances.data.transfers.length).toBe(1);
    const off = await send(cookie, 'PUT', `/api/v1/vehicles/${weekend?.id}/car-share`, {
      enabled: false,
    });
    expect(off.status).toBe(403);
  });

  test('a signed-in user who starts the demo keeps their own session', async () => {
    const res = await ctx.app.request(
      '/api/v1/auth/demo',
      { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: ctx.cookie } },
      socketFrom('198.51.100.250')
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    const me = await json<{ data: { demo: boolean; user: { id: string } } }>(
      await send(ctx.cookie, 'GET', '/api/v1/auth/me')
    );
    expect(me.data.demo).toBe(false);
    expect(me.data.user.id).toBe(ctx.user.id);
    expect(
      await appContext().asyncDb.select().from(sessions).where(eq(sessions.userId, DEMO_USER_ID))
    ).toEqual([]);
  });

  test('a stale session cookie still gets a demo session', async () => {
    const res = await ctx.app.request(
      '/api/v1/auth/demo',
      {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          Cookie: `${appContext().lucia.sessionCookieName}=not-a-session`,
        },
      },
      socketFrom('198.51.100.251')
    );
    expect(res.status).toBe(200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    const me = await json<{ data: { demo: boolean } }>(
      await send(cookie, 'GET', '/api/v1/auth/me')
    );
    expect(me.data.demo).toBe(true);
  });

  test('every mutating route refuses the demo user and nothing is written', async () => {
    const cookie = await demoCookie();
    const before = await rowCounts();
    const mutating = ctx.app.routes.filter(
      (r) => !['GET', 'HEAD', 'OPTIONS', 'ALL'].includes(r.method) && r.path.startsWith('/api/v1/')
    );
    expect(mutating.length).toBeGreaterThan(50);
    for (const route of mutating) {
      const path = route.path.replace(/:[^/]+/g, 'x');
      if (path === '/api/v1/auth/logout' || path === '/api/v1/auth/refresh') continue;
      const res = await send(cookie, route.method, path, {});
      expect(`${route.method} ${path} ${res.status}`).toBe(`${route.method} ${path} 403`);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe('DEMO_READ_ONLY');
    }
    expect((await send(cookie, 'POST', '/api/vehicles', {})).status).toBe(308);
    expect(await rowCounts()).toEqual(before);
  });

  test('the demo account stays read-only even without its Demo role', async () => {
    const cookie = await demoCookie();
    const [car] = await ctx.sql.all<{ id: string }>('SELECT id FROM vehicles WHERE user_id = ?', [
      DEMO_USER_ID,
    ]);
    if (!car) throw new Error('expected a demo car');
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ?', [DEMO_USER_ID]);
    const before = await rowCounts();
    const write = await send(cookie, 'POST', '/api/v1/expenses', {
      vehicleId: car.id,
      category: 'maintenance',
      expenseAmount: 12,
      date: '2026-01-15',
    });
    expect(write.status).toBe(403);
    expect((await json<{ error: { code: string } }>(write)).error.code).toBe('DEMO_READ_ONLY');
    const resolver = await loadingResolverFor(DEMO_USER_ID);
    await resolver.load([{ kind: 'vehicle', vehicleId: car.id }]);
    const resource = { kind: 'vehicle' as const, vehicleId: car.id };
    expect(resolver.can('vehicle.expense.write', resource).allow).toBe(false);
    expect(resolver.can('vehicle.write', resource).allow).toBe(false);
    expect(await rowCounts()).toEqual(before);
  });

  test('the demo guard holds when the first session lookup fails', async () => {
    expect(DEFERRED_SESSION_ROUTES.has('PATCH /api/v1/auth/me')).toBe(false);
    const cookie = await demoCookie();
    const before = await rowCounts();
    const lookup = spyOn(appContext().lucia, 'validateSession').mockImplementationOnce(() => {
      throw new Error('transient');
    });
    try {
      const res = await send(cookie, 'PATCH', '/api/v1/auth/me', { displayName: 'Renamed' });
      expect(res.status).toBe(403);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe('DEMO_READ_ONLY');
      expect(lookup).toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
    expect(await rowCounts()).toEqual(before);
  });

  test('a well-formed expense on a demo car is refused and the car stays readable', async () => {
    const cookie = await demoCookie();
    const [car] = await ctx.sql.all<{ id: string }>('SELECT id FROM vehicles WHERE user_id = ?', [
      DEMO_USER_ID,
    ]);
    if (!car) throw new Error('expected a demo car');
    const before = await rowCounts();
    const res = await send(cookie, 'POST', '/api/v1/expenses', {
      vehicleId: car.id,
      category: 'maintenance',
      expenseAmount: 12,
      date: '2026-01-15',
    });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe('DEMO_READ_ONLY');
    expect(await rowCounts()).toEqual(before);
    expect((await send(cookie, 'GET', `/api/v1/vehicles/${car.id}`)).status).toBe(200);
  });

  test('the demo garage holds no location, and the demo user cannot turn it on', async () => {
    const cookie = await demoCookie();
    const located = await ctx.sql.get<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM expenses WHERE lat_e6 IS NOT NULL)
        + (SELECT COUNT(*) FROM odometer_entries WHERE lat_e6 IS NOT NULL)
        + (SELECT COUNT(*) FROM trips WHERE start_lat_e6 IS NOT NULL OR end_lat_e6 IS NOT NULL) AS n`
    );
    expect(Number(located?.n)).toBe(0);
    const res = await send(cookie, 'PUT', '/api/v1/settings', { locationEnabled: true });
    expect(res.status).toBe(403);
    const prefs = await ctx.sql.get<{ on: unknown }>(
      'SELECT location_enabled AS "on" FROM user_preferences WHERE user_id = ?',
      [DEMO_USER_ID]
    );
    expect(Boolean(prefs?.on)).toBe(false);
  });

  test('provider, backup, sign-in and assistant reads are closed too', async () => {
    const cookie = await demoCookie();
    for (const path of [
      '/api/v1/providers',
      '/api/v1/sync/status',
      '/api/v1/sync/backups/download',
      '/api/v1/auth/accounts',
      '/api/v1/auth/link/google',
      '/api/v1/auth/callback/link/google',
      '/api/v1/auth/callback/provider/google',
      '/api/v1/auth/providers/connect/google',
    ]) {
      expect(`${path} ${(await send(cookie, 'GET', path)).status}`).toBe(`${path} 403`);
    }
    const received = '/api/v1/shares/received';
    expect(`${received} ${(await send(cookie, 'GET', received)).status}`).toBe(`${received} 200`);
    for (const path of [
      '/api/providers',
      '/API/V1/Providers',
      '/api//v1/providers',
      '/api/v1/providers/',
    ]) {
      expect(`${path} ${(await send(cookie, 'GET', path)).status}`).not.toBe(`${path} 200`);
    }
  });

  test("the demo user can't see or reach another user's data", async () => {
    const realVehicleId = await seedVehicle(ctx, { nickname: 'Real car' });
    const cookie = await demoCookie();
    const vehicles = await json<{ data: { id: string }[] }>(
      await send(cookie, 'GET', '/api/v1/vehicles')
    );
    expect(vehicles.data.map((v) => v.id)).not.toContain(realVehicleId);
    expect((await send(cookie, 'GET', `/api/v1/vehicles/${realVehicleId}`)).status).toBe(404);
    expect(
      (await send(cookie, 'GET', `/api/v1/expenses?vehicleId=${realVehicleId}`)).status
    ).not.toBe(200);
    const own = await json<{ data: { id: string }[] }>(await ctx.authed('GET', '/api/v1/vehicles'));
    expect(own.data.map((v) => v.id)).toEqual([realVehicleId]);
  });

  test('starting a demo session is rate-limited like sign-in', async () => {
    const statuses: number[] = [];
    for (let i = 0; i <= CONFIG.rateLimit.auth.limit; i++) {
      statuses.push((await startDemo('203.0.113.9')).status);
    }
    expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  test('behind a trusted proxy, a new forged X-Forwarded-For each time does not reset the limit', async () => {
    const limits = CONFIG.rateLimit as { trustedProxyIps: readonly string[] };
    const previous = limits.trustedProxyIps;
    limits.trustedProxyIps = ['172.16.0.0/12'];
    const viaProxy = (forwardedFor: string) =>
      ctx.app.request(
        '/api/v1/auth/demo',
        {
          method: 'POST',
          headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': forwardedFor },
        },
        socketFrom('172.18.0.2')
      );
    try {
      const statuses: number[] = [];
      for (let i = 0; i <= CONFIG.rateLimit.auth.limit; i++) {
        statuses.push((await viaProxy(`10.9.${i}.1, 203.0.113.44`)).status);
      }
      expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
      expect((await viaProxy('10.9.0.1, 203.0.113.45')).status).toBe(200);
    } finally {
      limits.trustedProxyIps = previous;
    }
  });

  test('a restart rebuilds the garage and ends every demo session', async () => {
    const cookie = await demoCookie();
    await prepareDemoGarage();
    expect((await send(cookie, 'GET', '/api/v1/vehicles')).status).toBe(401);
    expect(
      await appContext().asyncDb.select().from(users).where(eq(users.id, DEMO_USER_ID))
    ).toHaveLength(1);
  });

  test('a demo session expires after its hour, however often it is used', async () => {
    const stale = `demo_${Date.now() - CONFIG.demo.sessionDuration - 1000}_stale`;
    await appContext().lucia.createSession(DEMO_USER_ID, {}, { sessionId: stale });
    const res = await send(
      `${appContext().lucia.sessionCookieName}=${stale}`,
      'GET',
      '/api/v1/vehicles'
    );
    expect(res.status).toBe(401);
    expect(
      await appContext()
        .asyncDb.select()
        .from(sessions)
        .where(eq(sessions.id, storedSessionId(stale)))
    ).toEqual([]);

    const cookie = await demoCookie();
    const refreshed = await json<{ data: { session: { expiresAt: string } } }>(
      await send(cookie, 'POST', '/api/v1/auth/refresh')
    );
    expect(new Date(refreshed.data.session.expiresAt).getTime()).toBeLessThanOrEqual(
      Date.now() + CONFIG.demo.sessionDuration
    );
  });

  test('the hour holds for any session check, and validating never stretches it', async () => {
    const stale = `demo_${Date.now() - CONFIG.demo.sessionDuration - 1000}_stale`;
    await appContext().lucia.createSession(DEMO_USER_ID, {}, { sessionId: stale });
    expect((await appContext().lucia.validateSession(stale)).session).toBeNull();
    expect(
      await appContext()
        .asyncDb.select()
        .from(sessions)
        .where(eq(sessions.id, storedSessionId(stale)))
    ).toEqual([]);

    const live = (await demoCookie()).split('=')[1];
    expect((await appContext().lucia.validateSession(live)).user?.id).toBe(DEMO_USER_ID);
    const [row] = await appContext()
      .asyncDb.select()
      .from(sessions)
      .where(eq(sessions.id, storedSessionId(live)));
    expect(row.expiresAt * 1000).toBeLessThanOrEqual(Date.now() + CONFIG.demo.sessionDuration);
    await appContext().lucia.validateSession(live);
    const [after] = await appContext()
      .asyncDb.select()
      .from(sessions)
      .where(eq(sessions.id, storedSessionId(live)));
    expect(after.expiresAt).toBe(row.expiresAt);
  });

  test('a demo cookie never outlives the hour, whatever expiry it is handed', async () => {
    const live = (await demoCookie()).split('=')[1];
    const { session } = await appContext().lucia.validateSession(live);
    const app = new Hono().get('/', (c) => {
      setSessionCookie(c, appContext().lucia.sessionCookieName, session as Session);
      return c.body(null, 204);
    });
    const cookie = (await app.request('/')).headers.get('set-cookie') ?? '';
    expect(Number(/Max-Age=(\d+)/i.exec(cookie)?.[1])).toBeLessThanOrEqual(
      CONFIG.demo.sessionDuration / 1000
    );
    const expires = new Date(/Expires=([^;]+)/i.exec(cookie)?.[1] ?? '').getTime();
    expect(expires).toBeLessThanOrEqual(Date.now() + CONFIG.demo.sessionDuration);
  });

  test('starting a demo session clears expired ones', async () => {
    const stale = `demo_${Date.now() - CONFIG.demo.sessionDuration - 1000}_stale`;
    await appContext().lucia.createSession(DEMO_USER_ID, {}, { sessionId: stale });
    await demoCookie();
    const left = await appContext()
      .asyncDb.select()
      .from(sessions)
      .where(eq(sessions.userId, DEMO_USER_ID));
    expect(left.map((s) => s.id)).not.toContain(stale);
    expect(left).toHaveLength(1);
  });

  test('a rebuild that fails partway leaves no demo account behind', async () => {
    const restore = await failWrites(ctx.sql, {
      name: 'fail_demo_seed',
      table: 'vehicles',
      event: 'INSERT',
      message: 'seed failed',
      when: `NEW.user_id = '${DEMO_USER_ID}'`,
    });
    try {
      await expect(prepareDemoGarage()).rejects.toThrow();
    } finally {
      await restore();
    }
    expect(
      await appContext().asyncDb.select().from(users).where(eq(users.id, DEMO_USER_ID))
    ).toEqual([]);
    const leftovers = (await ctx.sql.get(
      "SELECT COUNT(*) AS n FROM user_preferences WHERE user_id = 'demo-garage'"
    )) as { n: number };
    expect(leftovers.n).toBe(0);
    expect((await startDemo()).status).toBe(404);
  });

  test('a failed rebuild surfaces the seeding error and leaves nothing of the new garage', async () => {
    await appContext().asyncDb.delete(users).where(eq(users.id, DEMO_USER_ID));
    const restore = await failWrites(ctx.sql, {
      name: 'fail_demo_seed',
      table: 'vehicles',
      event: 'INSERT',
      message: 'seed failed',
      when: `NEW.user_id = '${DEMO_USER_ID}'`,
    });
    let error: unknown;
    try {
      error = await prepareDemoGarage().catch((e: unknown) => e);
    } finally {
      await restore();
    }
    const cause = (error as { cause?: unknown }).cause ?? error;
    expect(String((cause as Error).message)).toContain('seed failed');
    const left = (await ctx.sql.get(
      "SELECT COUNT(*) AS n FROM role_assignments WHERE user_id = 'demo-garage'"
    )) as { n: number };
    expect(left.n).toBe(0);
    expect(
      await appContext().asyncDb.select().from(users).where(eq(users.id, DEMO_USER_ID))
    ).toEqual([]);
    expect((await startDemo()).status).toBe(404);
  });
});
