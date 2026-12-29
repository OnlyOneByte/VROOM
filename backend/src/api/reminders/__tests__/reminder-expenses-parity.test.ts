import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { CONFIG } from '../../../config';
import { errorHandler, optionalAuth } from '../../../middleware';
import { clearRateLimits } from '../../../middleware/rate-limit';
import { DEFERRED_SESSION_ROUTES, routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import {
  type Members,
  overrideOn,
  seedCar,
  seedMembers,
  shareCar,
} from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { SESSION_COOKIE_NAME } from '../../auth/session-store';
import { DEV_REFERENCE_SHA, devReminderExpenseRoutes } from './reference/dev-reminder-expenses';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const CAR = 'rxp-car';
const CAR_TWO = 'rxp-car-two';
const STRANGER_CAR = 'rxp-stranger-car';
const HIDDEN_FIRST_CAR = 'rxp-a-hidden-car';
const EMPTY = 'rxp-r-empty';
const NO_CAR = 'rxp-r-no-car';
const THREE = 'rxp-r-three';
const STRANGERS = 'rxp-r-stranger';
const PRIVATE = 'rxp-r-private';
const TIED = 'rxp-r-tied';
const MISSING = 'rxp-r-missing';
const DENIED_THEN_HIDDEN = 'rxp-r-denied-then-hidden';
const HIDDEN_THEN_DENIED = 'rxp-r-hidden-then-denied';
const LATE_HIDDEN_THEN_DENIED = 'rxp-r-late-hidden-then-denied';
const REVOKED = 'rxp-r-revoked';
const UNLINKED = 'rxp-r-unlinked';
const ROUTE_KEY = 'GET /api/v1/reminders/:id/expenses';
const limits = CONFIG.rateLimit.global as { limit: number };
const savedLimit = limits.limit;
const BASE = 1_706_000_000;

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/reminders', devReminderExpenseRoutes);

interface Caller {
  name: string;
  cookie: string;
}

let ctx: TestApp;
let m: Members;
let callers: Caller[];

const path = (reminderId: string) => `/api/v1/reminders/${reminderId}/expenses`;

async function reminder(id: string, ownerId: string, cars: string[]): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_category) VALUES (?, ?, 'Service', 'expense', 'monthly', 1704067200, 'maintenance')",
    [id, ownerId]
  );
  for (const car of cars) {
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      car,
    ]);
  }
}

interface ExpenseSeed {
  id: string;
  car: string;
  reminderId: string;
  category: string;
  date: number;
  createdAt?: number | null;
  userId?: string;
  extra?: string;
}

async function expense(row: ExpenseSeed): Promise<void> {
  const created = row.createdAt === undefined ? row.date : row.createdAt;
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, tags, date, mileage, description, expense_amount, volume, fuel_type, group_id, group_total, split_method, lat_e6, lng_e6, loc_precision, source_type, source_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '["auto"]', ?, 1200, 'Generated', 12345, ${row.extra === 'fuel' ? '9.5' : 'NULL'}, ${row.extra === 'fuel' ? "'87 (Regular)'" : 'NULL'}, ${row.extra === 'split' ? "'rxp-group', 24690, 'even'" : 'NULL, NULL, NULL'}, ${row.extra === 'split' ? "40712345, -74012345, 'exact'" : 'NULL, NULL, NULL'}, 'reminder', ?, ?, ?)`,
    [
      row.id,
      row.car,
      row.userId ?? ctx.user.id,
      row.userId ?? ctx.user.id,
      row.category,
      row.date,
      row.reminderId,
      created,
      created ?? row.date,
    ]
  );
}

async function seed(): Promise<void> {
  await seedCar(ctx, CAR);
  await seedCar(ctx, CAR_TWO);
  m = await seedMembers(ctx, CAR, 'rxp');
  await seedCar(ctx, STRANGER_CAR, m.stranger.id);
  await seedCar(ctx, HIDDEN_FIRST_CAR, m.stranger.id);
  const owner = ctx.user.id;
  await ctx.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'BHD'",
    [owner]
  );
  await reminder(EMPTY, owner, [CAR]);
  await reminder(NO_CAR, owner, []);
  await reminder(THREE, owner, [CAR, CAR_TWO]);
  await reminder(STRANGERS, m.stranger.id, [STRANGER_CAR]);
  await reminder(PRIVATE, owner, [CAR_TWO]);
  await reminder(TIED, owner, [CAR]);
  await reminder(DENIED_THEN_HIDDEN, owner, [CAR, STRANGER_CAR]);
  await reminder(HIDDEN_THEN_DENIED, owner, [HIDDEN_FIRST_CAR, CAR]);
  await reminder(LATE_HIDDEN_THEN_DENIED, owner, [STRANGER_CAR, CAR]);
  for (const reminderId of [DENIED_THEN_HIDDEN, HIDDEN_THEN_DENIED, LATE_HIDDEN_THEN_DENIED]) {
    await expense({ id: `${reminderId}-e`, car: CAR, reminderId, category: 'misc', date: BASE });
  }
  await expense({
    id: 'rxp-e3',
    car: CAR_TWO,
    reminderId: THREE,
    category: 'fuel',
    date: BASE + 300,
    extra: 'fuel',
  });
  await expense({
    id: 'rxp-e1',
    car: CAR,
    reminderId: THREE,
    category: 'maintenance',
    date: BASE + 100,
    extra: 'split',
  });
  await expense({
    id: 'rxp-e2',
    car: CAR,
    reminderId: THREE,
    category: 'financial',
    date: BASE + 200,
  });
  await expense({
    id: 'rxp-other-owner',
    car: STRANGER_CAR,
    reminderId: THREE,
    category: 'misc',
    date: BASE + 50,
    userId: m.stranger.id,
  });
  await expense({ id: 'rxp-p1', car: CAR_TWO, reminderId: PRIVATE, category: 'misc', date: BASE });
  await expense({
    id: 'rxp-s1',
    car: STRANGER_CAR,
    reminderId: STRANGERS,
    category: 'misc',
    date: BASE,
    userId: m.stranger.id,
  });
  await expense({
    id: 'rxp-t-b',
    car: CAR,
    reminderId: TIED,
    category: 'misc',
    date: BASE,
    createdAt: BASE + 5,
  });
  await expense({
    id: 'rxp-t-c',
    car: CAR,
    reminderId: TIED,
    category: 'misc',
    date: BASE,
    createdAt: BASE + 1,
  });
  await expense({
    id: 'rxp-t-a',
    car: CAR,
    reminderId: TIED,
    category: 'misc',
    date: BASE,
    createdAt: BASE + 5,
  });
  await expense({
    id: 'rxp-t-null',
    car: CAR,
    reminderId: TIED,
    category: 'misc',
    date: BASE,
    createdAt: null,
  });
  await expense({
    id: 'rxp-t-first',
    car: CAR,
    reminderId: TIED,
    category: 'misc',
    date: BASE - 10,
    createdAt: BASE + 9,
  });
  callers = [
    { name: 'owner', cookie: ctx.cookie },
    { name: 'viewer', cookie: m.viewer.cookie },
    { name: 'editor', cookie: m.editor.cookie },
    { name: 'coOwner', cookie: m.coOwner.cookie },
    { name: 'stranger', cookie: m.stranger.cookie },
    { name: 'disabled', cookie: m.disabled.cookie },
  ];
}

async function response(app: { request: TestApp['app']['request'] }, cookie: string, url: string) {
  const res = await app.request(url, { headers: { cookie } });
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: await res.text(),
  };
}

async function expectParity(reminderId: string, who: Caller[] = callers) {
  const seen: Record<string, number> = {};
  for (const caller of who) {
    const expected = await response(referenceApp, caller.cookie, path(reminderId));
    const actual = await response(ctx.app, caller.cookie, path(reminderId));
    expect({ who: caller.name, ...actual }).toEqual({ who: caller.name, ...expected });
    seen[caller.name] = actual.status;
  }
  return seen;
}

async function tripsOnBoth(cookie: string, reminderId: string) {
  const trips = async (app: { request: TestApp['app']['request'] }) => {
    const trace = await traceRequest(async () =>
      app.request(path(reminderId), { headers: { cookie } })
    );
    expect(trace.status).toBe(200);
    return trace.roundTrips;
  };
  return { reminderId, dev: await trips(referenceApp), now: await trips(ctx.app) };
}

async function ids(cookie: string, reminderId: string): Promise<string[]> {
  const res = await ctx.app.request(path(reminderId), { headers: { cookie } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { id: string }[] }).data.map((row) => row.id);
}

beforeEach(async () => {
  setSystemTime(NOW);
  ctx = await createTestApp();
  await seed();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  limits.limit = savedLimit;
  clearRateLimits();
  ctx.close();
  setSystemTime();
});

describe('GET /reminders/:id/expenses matches dev', () => {
  test('the reference is pinned to a dev commit', () => {
    expect(DEV_REFERENCE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  test('a reminder with no linked expenses', async () => {
    expect(await expectParity(EMPTY)).toEqual({
      owner: 200,
      viewer: 200,
      editor: 200,
      coOwner: 200,
      stranger: 404,
      disabled: 401,
    });
    expect(await ids(ctx.cookie, EMPTY)).toEqual([]);
    expect((await expectParity(NO_CAR))['owner']).toBe(200);
    expect(await ids(ctx.cookie, NO_CAR)).toEqual([]);
  });

  test('three expenses across two cars, one car shared without financial access', async () => {
    expect(await expectParity(THREE)).toEqual({
      owner: 200,
      viewer: 200,
      editor: 200,
      coOwner: 200,
      stranger: 404,
      disabled: 401,
    });
    expect(await ids(ctx.cookie, THREE)).toEqual(['rxp-e1', 'rxp-e2', 'rxp-e3']);
    expect(await ids(m.viewer.cookie, THREE)).toEqual(['rxp-e1']);
    expect(await ids(m.coOwner.cookie, THREE)).toEqual(['rxp-e1', 'rxp-e2']);
  });

  test('a reminder the caller cannot see keeps its status', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    for (const reminderId of [STRANGERS, PRIVATE, MISSING, EMPTY]) {
      await expectParity(reminderId);
    }
    expect((await expectParity(STRANGERS))['owner']).toBe(404);
    expect((await expectParity(PRIVATE))['viewer']).toBe(404);
    expect((await expectParity(MISSING))['owner']).toBe(404);
    const denied = await expectParity(EMPTY, [{ name: 'editor', cookie: m.editor.cookie }]);
    expect(denied['editor']).toBe(403);
  });

  test('a denied car and a hidden car on one reminder answer as dev does in any link order', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    const editor = [{ name: 'editor', cookie: m.editor.cookie }];
    expect(await expectParity(DENIED_THEN_HIDDEN, editor)).toEqual({ editor: 403 });
    expect(await expectParity(HIDDEN_THEN_DENIED, editor)).toEqual({ editor: 404 });
    const lateHidden = await expectParity(LATE_HIDDEN_THEN_DENIED, editor);
    expect([403, 404]).toContain(lateHidden['editor'] ?? 0);
  });

  test('a denied caller never reads the expenses', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    const denials = [
      { cookie: m.stranger.cookie, reminderId: THREE, status: 404 },
      { cookie: m.viewer.cookie, reminderId: PRIVATE, status: 404 },
      { cookie: m.editor.cookie, reminderId: THREE, status: 403 },
      { cookie: m.editor.cookie, reminderId: DENIED_THEN_HIDDEN, status: 403 },
      { cookie: m.editor.cookie, reminderId: LATE_HIDDEN_THEN_DENIED, status: 0 },
    ];
    for (const { cookie, reminderId, status } of denials) {
      const trace = await traceRequest(async () =>
        ctx.app.request(path(reminderId), { headers: { cookie } })
      );
      if (status) expect(trace.status).toBe(status);
      else expect([403, 404]).toContain(trace.status);
      expect(trace.sql.filter((text) => text.includes('"expenses"'))).toEqual([]);
    }
  });

  test('rows on the same date come back by creation time with no time first, then id', async () => {
    const order = ['rxp-t-first', 'rxp-t-null', 'rxp-t-c', 'rxp-t-a', 'rxp-t-b'];
    expect(await ids(ctx.cookie, TIED)).toEqual(order);
    expect(await ids(m.viewer.cookie, TIED)).toEqual(order);
  });

  test('the handler reads the reminder, its expenses and the owner currency in one statement', async () => {
    for (const cookie of [ctx.cookie, m.viewer.cookie, m.coOwner.cookie]) {
      for (const reminderId of [EMPTY, THREE, PRIVATE, TIED]) {
        const trace = await traceRequest(async () =>
          ctx.app.request(path(reminderId), { headers: { cookie } })
        );
        expect(
          trace.sql.filter((text) => /^select [^()]* from "user_preferences"/i.test(text))
        ).toEqual([]);
        expect(trace.sql.filter((text) => text.includes('"expenses"'))).toHaveLength(
          trace.status === 200 ? 1 : 0
        );
      }
    }
    const res = await ctx.app.request(path(THREE), { headers: { cookie: m.viewer.cookie } });
    const body = (await res.json()) as { data: { id: string; expenseAmount: number }[] };
    expect(body.data).toEqual([expect.objectContaining({ id: 'rxp-e1', expenseAmount: 12.345 })]);
  });

  test('the owner and a member read it in five round trips, three fewer than dev', async () => {
    const callersWithAccess = [ctx.cookie, m.viewer.cookie, m.editor.cookie, m.coOwner.cookie];
    for (const cookie of callersWithAccess) {
      for (const reminderId of [EMPTY, THREE, TIED]) {
        expect(await tripsOnBoth(cookie, reminderId)).toEqual({ reminderId, dev: 8, now: 5 });
      }
    }
  });

  test('an expense on a car no longer linked to the reminder costs one grant read, six trips in all', async () => {
    await reminder(UNLINKED, ctx.user.id, [CAR]);
    await expense({ id: 'rxp-u1', car: CAR, reminderId: UNLINKED, category: 'misc', date: BASE });
    await expense({
      id: 'rxp-u2',
      car: CAR_TWO,
      reminderId: UNLINKED,
      category: 'misc',
      date: BASE + 1,
    });
    const callersWithAccess = [ctx.cookie, m.viewer.cookie, m.editor.cookie, m.coOwner.cookie];
    for (const cookie of callersWithAccess) {
      expect(await tripsOnBoth(cookie, UNLINKED)).toEqual({ reminderId: UNLINKED, dev: 9, now: 6 });
    }
    await expectParity(UNLINKED);
    expect(await ids(ctx.cookie, UNLINKED)).toEqual(['rxp-u1', 'rxp-u2']);
    expect(await ids(m.viewer.cookie, UNLINKED)).toEqual(['rxp-u1']);
  });

  test('an expense on a car whose share was revoked before the request returns no row', async () => {
    await shareCar(ctx, CAR_TWO, m.viewer, 'viewer');
    await reminder(REVOKED, ctx.user.id, [CAR]);
    await expense({ id: 'rxp-v1', car: CAR, reminderId: REVOKED, category: 'misc', date: BASE });
    await expense({
      id: 'rxp-v2',
      car: CAR_TWO,
      reminderId: REVOKED,
      category: 'misc',
      date: BASE + 1,
    });
    expect(await ids(m.viewer.cookie, REVOKED)).toEqual(['rxp-v1', 'rxp-v2']);
    await ctx.sql.run(
      "UPDATE vehicle_shares SET status = 'revoked' WHERE vehicle_id = ? AND shared_with_id = ?",
      [CAR_TWO, m.viewer.id]
    );
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
      m.viewer.id,
      CAR_TWO,
    ]);
    await expectParity(REVOKED);
    expect(await tripsOnBoth(m.viewer.cookie, REVOKED)).toEqual({
      reminderId: REVOKED,
      dev: 9,
      now: 6,
    });
    expect(await ids(m.viewer.cookie, REVOKED)).toEqual(['rxp-v1']);
    expect(await ids(ctx.cookie, REVOKED)).toEqual(['rxp-v1', 'rxp-v2']);
  });

  test('a signed-in caller is limited per account, not by a busy shared address', async () => {
    expect(DEFERRED_SESSION_ROUTES.has(ROUTE_KEY)).toBe(false);
    limits.limit = 1;
    const ip = '198.51.100.21';
    const signedOut = () =>
      ctx.app.request(
        `/api/v1/vehicles/${CAR}`,
        { headers: { cookie: `${SESSION_COOKIE_NAME}=not-a-session` } },
        socketFrom(ip)
      );
    for (let i = 0; i < 10; i++) expect((await signedOut()).status).toBe(401);
    expect((await signedOut()).status).toBe(429);
    const res = await ctx.app.request(
      path(EMPTY),
      { headers: { cookie: ctx.cookie } },
      socketFrom(ip)
    );
    expect(res.status).toBe(200);
  });
});
