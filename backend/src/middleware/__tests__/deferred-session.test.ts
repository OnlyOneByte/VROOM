import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { storedSessionId } from '../../api/auth/session-id';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { traceStatements } from '../../db/statement-count';
import { DEFERRED_SESSION_ROUTES } from '../../permissions/route-guard';
import {
  createTestApp,
  requestAs,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../test-helpers/http-client';
import { sendSweepCall } from '../../test-helpers/route-bodies';
import { sweepRequests } from '../../test-helpers/route-sweep';
import { seedVehicle } from '../../test-helpers/seed';
import { logger } from '../../utils/logger';
import { requireAuth } from '../auth';
import { errorHandler } from '../error-handler';
import { clearRateLimits } from '../rate-limit';

const TRANSACTION_CONTROL_STATEMENT = /^(begin|commit|rollback)\b/i;

let ctx: TestApp;
let vehicleId: string;
let ipCounter = 0;
const limits = CONFIG.rateLimit.global as { limit: number };
const savedLimit = limits.limit;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
  clearRateLimits();
}, SETUP_TIMEOUT_MS);
afterEach(() => {
  limits.limit = savedLimit;
  clearRateLimits();
  ctx.close();
});

const cookieName = () => appContext().lucia.sessionCookieName;
const expense = () => ({
  vehicleId,
  category: 'maintenance',
  expenseAmount: 12,
  date: '2026-01-15',
});

function send(
  method: string,
  path: string,
  opts: { cookie?: string; body?: string; ip?: string } = {}
): Promise<Response> {
  const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin' };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const ip = opts.ip ?? `203.0.113.${++ipCounter % 250}`;
  return Promise.resolve(
    ctx.app.request(path, { method, headers, body: opts.body }, socketFrom(ip))
  );
}

const saveExpense = (opts: { cookie?: string; body?: string; ip?: string } = {}) =>
  send('POST', '/api/v1/expenses', { body: JSON.stringify(expense()), ...opts });
const readCar = (opts: { cookie?: string; ip?: string } = {}) =>
  send('GET', `/api/v1/vehicles/${vehicleId}`, opts);

async function setSessionExpiry(cookie: string, secondsFromNow: number): Promise<void> {
  const id = storedSessionId(cookie.split('=')[1] as string);
  const at = Math.floor(Date.now() / 1000) + secondsFromNow;
  await ctx.sql.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [at, id]);
}

async function sessionRows(cookie: string) {
  const id = storedSessionId(cookie.split('=')[1] as string);
  return ctx.sql.all<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE id = ?', [id]);
}

const garbage = () => `${cookieName()}=not-a-session`;

describe('a signed-out caller on a route that checks the session with its permissions', () => {
  const cases: [string, () => Promise<Response>][] = [
    ['no cookie, valid body', () => saveExpense()],
    ['unknown session, valid body', () => saveExpense({ cookie: garbage() })],
    ['unknown session, malformed JSON', () => saveExpense({ cookie: garbage(), body: '{"veh' })],
    ['unknown session, invalid body', () => saveExpense({ cookie: garbage(), body: '{}' })],
    ['unknown session, empty body', () => saveExpense({ cookie: garbage(), body: '' })],
    ['no cookie, car read', () => readCar()],
    ['unknown session, car read', () => readCar({ cookie: garbage() })],
    [
      'unknown session, car that does not exist',
      () => send('GET', '/api/v1/vehicles/nope', { cookie: garbage() }),
    ],
  ];

  test.each(cases)('always gets 401: %s', async (_, call) => {
    const before = await ctx.sql.all('SELECT id FROM expenses');
    const res = await call();
    expect(res.status).toBe(401);
    expect(await ctx.sql.all('SELECT id FROM expenses')).toEqual(before);
  });

  test('no log line carries body content', async () => {
    const lines: string[] = [];
    const methods = ['debug', 'info', 'warn', 'error'] as const;
    const spies = methods.map((method) =>
      spyOn(logger, method).mockImplementation((...args: unknown[]) => {
        lines.push(
          JSON.stringify(args, (_, v) =>
            v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v
          )
        );
      })
    );
    const { cookie } = await requestAs(ctx, ctx.user.id);
    try {
      for (const caller of [garbage(), cookie, undefined]) {
        await saveExpense({ cookie: caller, body: '{"vehicleId":"MARKER-body-' });
        await saveExpense({
          cookie: caller,
          body: '{"vehicleId":"MARKER-x","category":"MARKER-y"}',
        });
        await saveExpense({ cookie: caller, body: '{"vehicleId": MARKER }' });
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes('MARKER'))).toEqual([]);
  });

  test('an error raised before the session check is logged without its message', async () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.post('/api/v1/expenses', requireAuth, () => {
      throw new Error('Unexpected token in JSON at position 3: MARKER-secret');
    });
    const lines: string[] = [];
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((method) =>
      spyOn(logger, method).mockImplementation((...args: unknown[]) => {
        lines.push(JSON.stringify(args, (_, v) => (v instanceof Error ? String(v.stack) : v)));
      })
    );
    try {
      const res = await app.request(
        '/api/v1/expenses',
        { method: 'POST', headers: { Cookie: garbage() } },
        socketFrom('203.0.113.9')
      );
      expect(res.status).toBe(401);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(lines.some((line) => line.includes('Server error before the session check'))).toBe(true);
    expect(lines.filter((line) => line.includes('MARKER'))).toEqual([]);
  });

  test('each such route checks the session in requireAuth and authorize()', () => {
    for (const key of DEFERRED_SESSION_ROUTES) {
      const [method, path] = key.split(' ') as [string, string];
      const onRoute = ctx.app.routes.filter((r) => r.method === method && r.path === path);
      const before = ctx.app.routes.filter(
        (r) => r.method === 'ALL' && r.path.endsWith('/*') && path.startsWith(r.path.slice(0, -2))
      );
      expect({ key, authorize: onRoute.some((r) => r.handler.name === 'authorized') }).toEqual({
        key,
        authorize: true,
      });
      expect({ key, requireAuth: before.some((r) => r.handler === requireAuth) }).toEqual({
        key,
        requireAuth: true,
      });
    }
  });

  test('every deferred route answers 401 and reads only the session first', async () => {
    const swept = sweepRequests('nobody').filter(([key]) => DEFERRED_SESSION_ROUTES.has(key));
    expect(swept.length).toBeGreaterThan(80);
    const signedOut = async (
      [key, method, path, call]: (typeof swept)[number],
      cookie: string
    ): Promise<string | null> => {
      const { result, live } = await traceStatements(() =>
        sendSweepCall(ctx.app, cookie, method, path, call ?? {})
      );
      const reads = live.sent.filter((text) => !TRANSACTION_CONTROL_STATEMENT.test(text));
      const onlySession = reads.every(
        (text) => /^select /i.test(text) && text.includes('"sessions"')
      );
      const ok = result.status === 401 && onlySession && reads.length <= (cookie ? 1 : 0);
      return ok ? null : `${key} ${cookie ? 'unknown session' : 'no cookie'}: ${result.status}`;
    };
    const problems: string[] = [];
    for (const route of swept) {
      for (const cookie of [garbage(), '']) {
        const problem = await signedOut(route, cookie);
        if (problem) problems.push(problem);
      }
    }
    expect(problems).toEqual([]);
  });

  test('a body naming many cars still costs one small statement before the 401', async () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => `made-up-car-${i}`);
    const body = JSON.stringify({
      name: 'Oil change',
      type: 'notification',
      frequency: 'monthly',
      startDate: '2026-01-15T00:00:00.000Z',
      vehicleIds: ids,
    });
    const { result, live } = await traceStatements(() =>
      send('POST', '/api/v1/reminders', { cookie: garbage(), body })
    );
    expect(result.status).toBe(401);
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]).not.toContain('made-up-car');
    expect((live.sent[0] ?? '').length).toBeLessThan(20_000);
  });

  test('touches the database only for the session check', async () => {
    const malformed = await traceStatements(() =>
      saveExpense({ cookie: garbage(), body: '{"veh' })
    );
    const valid = await traceStatements(() => saveExpense({ cookie: garbage() }));
    const none = await traceStatements(() => saveExpense());
    for (const { result, live } of [malformed, valid, none]) {
      expect(result.status).toBe(401);
      for (const text of live.sent) {
        expect(text).toMatch(/^select /i);
        expect(text).toContain('"sessions"');
      }
    }
    expect(malformed.live.sent).toHaveLength(1);
    expect(valid.live.sent).toHaveLength(1);
    expect(none.live.sent).toHaveLength(0);
  });

  test('an expired session gets 401 and is removed, as on any other route', async () => {
    for (const path of ['/api/v1/expenses', '/api/v1/settings']) {
      const { cookie } = await requestAs(ctx, ctx.user.id);
      await setSessionExpiry(cookie, -60);
      const res =
        path === '/api/v1/expenses'
          ? await saveExpense({ cookie })
          : await send('GET', path, { cookie });
      expect(`${path} ${res.status}`).toBe(`${path} 401`);
      expect(await sessionRows(cookie)).toEqual([]);
    }
  });
});

describe('a signed-in caller on those routes', () => {
  test('a bad body still gets 400 after the session check', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    expect((await saveExpense({ cookie, body: '{"veh' })).status).toBe(400);
    expect((await saveExpense({ cookie, body: '{}' })).status).toBe(400);
  });

  test('a session due for refresh is extended and re-issued, as on any other route', async () => {
    const halfLife = CONFIG.auth.sessionDuration / 2000;
    for (const call of [
      (cookie: string) => saveExpense({ cookie }),
      (cookie: string) => readCar({ cookie }),
      (cookie: string) => send('GET', '/api/v1/settings', { cookie }),
    ]) {
      const { cookie } = await requestAs(ctx, ctx.user.id);
      await setSessionExpiry(cookie, halfLife - 3600);
      const res = await call(cookie);
      expect(res.status).toBeLessThan(300);
      expect(res.headers.get('set-cookie') ?? '').toContain(`${cookieName()}=`);
      const [row] = await sessionRows(cookie);
      expect(Number(row?.expires_at)).toBeGreaterThan(
        Math.floor(Date.now() / 1000) + halfLife + 3600
      );
    }
  });

  test('a disabled or waiting account sending a bad body is refused as on other routes', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await ctx.sql.run('UPDATE users SET pending_approval_at = ? WHERE id = ?', [
      Math.floor(Date.now() / 1000),
      ctx.user.id,
    ]);
    const waiting = (await send('GET', '/api/v1/settings', { cookie })).status;
    expect(waiting).toBe(403);
    expect((await saveExpense({ cookie, body: '{}' })).status).toBe(waiting);
    expect((await saveExpense({ cookie, body: '{"veh' })).status).toBe(waiting);
    await ctx.sql.run('UPDATE users SET pending_approval_at = NULL, disabled_at = ? WHERE id = ?', [
      Math.floor(Date.now() / 1000),
      ctx.user.id,
    ]);
    const disabled = await requestAs(ctx, ctx.user.id);
    expect((await saveExpense({ cookie: disabled.cookie, body: '{}' })).status).toBe(401);
    const again = await requestAs(ctx, ctx.user.id);
    expect((await send('GET', '/api/v1/settings', { cookie: again.cookie })).status).toBe(401);
  });

  test('an account waiting for approval is refused the same way as on other routes', async () => {
    await ctx.sql.run('UPDATE users SET pending_approval_at = ? WHERE id = ?', [
      Math.floor(Date.now() / 1000),
      ctx.user.id,
    ]);
    const { cookie } = await requestAs(ctx, ctx.user.id);
    const other = await send('GET', '/api/v1/settings', { cookie });
    expect(other.status).toBe(403);
    expect((await saveExpense({ cookie })).status).toBe(other.status);
    expect((await readCar({ cookie })).status).toBe(other.status);
  });
});

describe('rate limits on those routes', () => {
  test('the per-user limit applies once the session is known, shared with other routes', async () => {
    limits.limit = 3;
    const { cookie } = await requestAs(ctx, ctx.user.id);
    expect((await send('GET', '/api/v1/settings', { cookie })).status).toBe(200);
    expect((await saveExpense({ cookie })).status).toBe(201);
    expect((await readCar({ cookie })).status).toBe(200);
    expect((await saveExpense({ cookie })).status).toBe(429);
    expect((await readCar({ cookie })).status).toBe(429);
  });

  test('a request refused for its body still counts once against the per-user limit', async () => {
    limits.limit = 3;
    const { cookie } = await requestAs(ctx, ctx.user.id);
    expect((await saveExpense({ cookie, body: '{}' })).status).toBe(400);
    expect((await saveExpense({ cookie, body: '{"veh' })).status).toBe(400);
    expect((await saveExpense({ cookie })).status).toBe(201);
    expect((await saveExpense({ cookie, body: '{}' })).status).toBe(429);
  });

  test('before the body is read, one address gets ten times the per-user limit', async () => {
    limits.limit = 2;
    const ip = '198.51.100.77';
    for (let i = 0; i < 20; i++) {
      expect((await saveExpense({ cookie: garbage(), body: '{"veh', ip })).status).toBe(401);
    }
    expect((await saveExpense({ cookie: garbage(), ip })).status).toBe(429);
    expect((await readCar({ ip })).status).toBe(429);
    expect((await readCar({ ip: '198.51.100.78' })).status).toBe(401);
  });

  test('the reminder trigger checks the session first and keeps its own per-user limit', async () => {
    const trigger = (opts: { cookie?: string; ip?: string } = {}) =>
      send('POST', '/api/v1/reminders/trigger', opts);
    expect(DEFERRED_SESSION_ROUTES.has('POST /api/v1/reminders/trigger')).toBe(true);
    const ip = '198.51.100.90';
    const { cookie } = await requestAs(ctx, ctx.user.id);
    for (let i = 0; i < CONFIG.rateLimit.trigger.limit; i++) {
      expect((await trigger({ cookie, ip })).status).toBe(200);
    }
    expect((await trigger({ cookie, ip })).status).toBe(429);
    expect((await trigger({ ip })).status).toBe(401);
    expect((await trigger({ cookie: garbage(), ip })).status).toBe(401);
    expect((await send('GET', '/api/v1/settings', { cookie, ip })).status).toBe(200);
  });

  test('the reminder trigger logs nothing about its query before the session is known', async () => {
    const warn = spyOn(logger, 'warn');
    const zoneWarnings = () =>
      warn.mock.calls.filter(([message]) => String(message).includes('time zone')).length;
    try {
      const path = '/api/v1/reminders/trigger?timeZone=Not%2FAZone';
      expect((await send('POST', path, { cookie: garbage() })).status).toBe(401);
      expect(zoneWarnings()).toBe(0);
      const { cookie } = await requestAs(ctx, ctx.user.id);
      expect((await send('POST', path, { cookie })).status).toBe(200);
      expect(zoneWarnings()).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});
