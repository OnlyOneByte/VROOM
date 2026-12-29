import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { errorHandler, optionalAuth } from '../../../middleware';
import { routeGuard } from '../../../permissions/route-guard';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { type Members, overrideOn, seedCar, seedMembers } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { DEV_REFERENCE_SHA, devReminderExpenseRoutes } from './reference/dev-reminder-expenses';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const CAR = 'rxp-car';
const CAR_TWO = 'rxp-car-two';
const STRANGER_CAR = 'rxp-stranger-car';
const EMPTY = 'rxp-r-empty';
const NO_CAR = 'rxp-r-no-car';
const THREE = 'rxp-r-three';
const STRANGERS = 'rxp-r-stranger';
const PRIVATE = 'rxp-r-private';
const TIED = 'rxp-r-tied';
const MISSING = 'rxp-r-missing';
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
  createdAt?: number;
  userId?: string;
  extra?: string;
}

async function expense(row: ExpenseSeed): Promise<void> {
  const created = row.createdAt ?? row.date;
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
      created,
    ]
  );
}

async function seed(): Promise<void> {
  await seedCar(ctx, CAR);
  await seedCar(ctx, CAR_TWO);
  m = await seedMembers(ctx, CAR, 'rxp');
  await seedCar(ctx, STRANGER_CAR, m.stranger.id);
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

  test('rows on the same date come back by creation time, then id', async () => {
    expect(await ids(ctx.cookie, TIED)).toEqual(['rxp-t-first', 'rxp-t-c', 'rxp-t-a', 'rxp-t-b']);
    expect(await ids(m.viewer.cookie, TIED)).toEqual([
      'rxp-t-first',
      'rxp-t-c',
      'rxp-t-a',
      'rxp-t-b',
    ]);
  });

  test('the owner and a member read it in at most three round trips', async () => {
    for (const cookie of [ctx.cookie, m.viewer.cookie]) {
      const trace = await traceRequest(async () =>
        ctx.app.request(path(EMPTY), { headers: { cookie } })
      );
      expect(trace.status).toBe(200);
      expect(trace.roundTrips).toBeLessThanOrEqual(3);
    }
  });
});
