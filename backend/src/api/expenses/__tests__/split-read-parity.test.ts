import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { appContext, repos } from '../../../app-context';
import { errorHandler, optionalAuth } from '../../../middleware';
import { routeGuard } from '../../../permissions/route-guard';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { updatePreferencesWithCurrency } from '../../settings/repository';
import { DEV_REFERENCE_SHA, devSplitReadRoutes } from './reference/dev-split-read';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const CAR = 'srp-car';
const CAR_PRIVATE = 'srp-car-private';
const CAR_SHARED = 'srp-car-shared';
const STRANGER_CAR = 'srp-stranger-car';
const OWN_PAIR = 'srp-g-own-pair';
const SHARED_PAIR = 'srp-g-shared-pair';
const FINANCIAL = 'srp-g-financial';
const THREE_LEGS = 'srp-g-three-legs';
const STRANGERS = 'srp-g-stranger';
const MOVED = 'srp-g-moved';
const CAR_MOVED = 'srp-car-moved';
const MISSING = 'srp-g-missing';
const BASE = 1_706_000_000;

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/expenses', devSplitReadRoutes);

interface Caller {
  name: string;
  cookie: string;
}

interface Leg {
  id: string;
  car: string;
  amount: number;
  userId?: string;
}

let ctx: TestApp;
let m: Members;
let callers: Caller[];

const path = (groupId: string) => `/api/v1/expenses/split/${groupId}`;

async function group(groupId: string, category: string, legs: Leg[]): Promise<void> {
  const total = legs.reduce((sum, leg) => sum + leg.amount, 0);
  for (const [index, leg] of legs.entries()) {
    const owner = leg.userId ?? ctx.user.id;
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, tags, date, mileage, description, expense_amount, group_id, group_total, split_method, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '["split"]', ?, 1200, 'Shared bill', ?, ?, ?, 'absolute', ?, ?)`,
      [
        leg.id,
        leg.car,
        owner,
        owner,
        category,
        BASE,
        leg.amount,
        groupId,
        total,
        BASE + index,
        BASE + index,
      ]
    );
  }
}

async function seed(): Promise<void> {
  await seedCar(ctx, CAR);
  await seedCar(ctx, CAR_PRIVATE);
  await seedCar(ctx, CAR_SHARED);
  m = await seedMembers(ctx, CAR, 'srp');
  for (const member of [m.viewer, m.editor, m.coOwner]) {
    await shareCar(ctx, CAR_SHARED, member, 'viewer');
  }
  await seedCar(ctx, STRANGER_CAR, m.stranger.id);
  await ctx.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'BHD'",
    [ctx.user.id]
  );
  await group(OWN_PAIR, 'maintenance', [
    { id: 'srp-o1', car: CAR, amount: 12_345 },
    { id: 'srp-o2', car: CAR_PRIVATE, amount: 6_789 },
  ]);
  await group(SHARED_PAIR, 'maintenance', [
    { id: 'srp-s2', car: CAR_SHARED, amount: 1_001 },
    { id: 'srp-s1', car: CAR, amount: 2_002 },
  ]);
  await group(FINANCIAL, 'financial', [
    { id: 'srp-f1', car: CAR, amount: 5_000 },
    { id: 'srp-f2', car: CAR_SHARED, amount: 5_000 },
  ]);
  await group(THREE_LEGS, 'misc', [
    { id: 'srp-t3', car: CAR, amount: 100 },
    { id: 'srp-t1', car: CAR_SHARED, amount: 200 },
    { id: 'srp-t2', car: CAR, amount: 300 },
  ]);
  await seedCar(ctx, CAR_MOVED, m.coOwner.id);
  await group(MOVED, 'maintenance', [
    { id: 'srp-m1', car: CAR_MOVED, amount: 7_500 },
    { id: 'srp-m2', car: CAR_MOVED, amount: 2_500 },
  ]);
  await group(STRANGERS, 'maintenance', [
    { id: 'srp-x1', car: STRANGER_CAR, amount: 4_000, userId: m.stranger.id },
  ]);
  callers = [
    { name: 'owner', cookie: ctx.cookie },
    { name: 'viewer', cookie: m.viewer.cookie },
    { name: 'editor', cookie: m.editor.cookie },
    { name: 'coOwner', cookie: m.coOwner.cookie },
    { name: 'stranger', cookie: m.stranger.cookie },
    { name: 'disabled', cookie: m.disabled.cookie },
  ];
}

interface SplitBody {
  data?: { siblings?: { id: string }[] };
}

function byId(body: SplitBody): SplitBody {
  const siblings = body.data?.siblings;
  if (!siblings) return body;
  const sorted = [...siblings].sort((a, b) => a.id.localeCompare(b.id));
  return { ...body, data: { ...body.data, siblings: sorted } };
}

function siblingsById(text: string): string {
  const parsed = JSON.parse(text) as SplitBody;
  expect(JSON.stringify(parsed)).toBe(text);
  return JSON.stringify(byId(parsed));
}

async function response(app: { request: TestApp['app']['request'] }, cookie: string, url: string) {
  const res = await app.request(url, { headers: { cookie } });
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: res.status === 200 ? siblingsById(text) : text,
  };
}

async function expectParity(groupId: string, who: Caller[] = callers) {
  const seen: Record<string, number> = {};
  for (const caller of who) {
    const expected = await response(referenceApp, caller.cookie, path(groupId));
    const actual = await response(ctx.app, caller.cookie, path(groupId));
    expect({ who: caller.name, ...actual }).toEqual({ who: caller.name, ...expected });
    seen[caller.name] = actual.status;
  }
  return seen;
}

async function ids(cookie: string, groupId: string): Promise<string[]> {
  const res = await ctx.app.request(path(groupId), { headers: { cookie } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { siblings: { id: string }[] } };
  return body.data.siblings.map((leg) => leg.id).sort();
}

async function tripsOnBoth(cookie: string, groupId: string) {
  const trips = async (app: { request: TestApp['app']['request'] }) => {
    const trace = await traceRequest(async () =>
      app.request(path(groupId), { headers: { cookie } })
    );
    expect(trace.status).toBe(200);
    return trace.roundTrips;
  };
  return { groupId, dev: await trips(referenceApp), now: await trips(ctx.app) };
}

async function denyEditorExpenseReads(): Promise<void> {
  for (const car of [CAR, CAR_SHARED]) {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, 'vehicle.expense.read', 'deny')",
      [`srp-deny-${car}`, m.editor.id, car]
    );
  }
}

const FULL_LEG_READ =
  /^select ("expenses"\.)?"id", ("expenses"\.)?"vehicle_id", .* from "expenses"/i;
const PREFERENCES_READ = /^select [^()]* from "user_preferences"/i;

async function setOwnerCurrencyWithoutRescale(currency: string): Promise<void> {
  await ctx.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
    currency,
    ctx.user.id,
  ]);
}

async function resetSharedPairAtUsd(): Promise<void> {
  await setOwnerCurrencyWithoutRescale('USD');
  const legs: [string, number, number][] = [
    ['srp-s2', 1_001, BASE],
    ['srp-s1', 2_002, BASE + 1],
  ];
  for (const [id, amount, at] of legs) {
    await ctx.sql.run(
      'UPDATE expenses SET expense_amount = ?, group_total = 3003, updated_at = ? WHERE id = ?',
      [amount, at, id]
    );
  }
}

async function changeOwnerCurrency(currencyUnit: string): Promise<void> {
  await updatePreferencesWithCurrency(appContext().asyncDb, ctx.user.id, { currencyUnit });
}

async function withCurrencyChangeAfterHandlerGroupCheck<T>(
  currencyUnit: string,
  run: () => Promise<T>
): Promise<T> {
  const repo = repos().expenses;
  const original = repo.getSplitGroupAccessInfo;
  let calls = 0;
  repo.getSplitGroupAccessInfo = async (...args) => {
    const info = await original.apply(repo, args);
    calls += 1;
    if (calls === 2) await changeOwnerCurrency(currencyUnit);
    return info;
  };
  try {
    return await run();
  } finally {
    repo.getSplitGroupAccessInfo = original;
    expect(calls).toBe(2);
  }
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

describe('GET /expenses/split/:id matches dev', () => {
  test('the reference is pinned to a dev commit', () => {
    expect(DEV_REFERENCE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  test('a split across a shared and a private car', async () => {
    expect(await expectParity(OWN_PAIR)).toEqual({
      owner: 200,
      viewer: 404,
      editor: 404,
      coOwner: 404,
      stranger: 404,
      disabled: 401,
    });
    expect(await ids(ctx.cookie, OWN_PAIR)).toEqual(['srp-o1', 'srp-o2']);
  });

  test('a split across two shared cars reads the same for every member', async () => {
    expect(await expectParity(SHARED_PAIR)).toEqual({
      owner: 200,
      viewer: 200,
      editor: 200,
      coOwner: 200,
      stranger: 404,
      disabled: 401,
    });
    expect(await expectParity(THREE_LEGS)).toEqual({
      owner: 200,
      viewer: 200,
      editor: 200,
      coOwner: 200,
      stranger: 404,
      disabled: 401,
    });
    for (const { cookie } of callers.slice(0, 4)) {
      expect(await ids(cookie, SHARED_PAIR)).toEqual(['srp-s1', 'srp-s2']);
      expect(await ids(cookie, THREE_LEGS)).toEqual(['srp-t1', 'srp-t2', 'srp-t3']);
    }
  });

  test('amounts use the owner currency scale', async () => {
    const res = await ctx.app.request(path(SHARED_PAIR), { headers: { cookie: m.viewer.cookie } });
    const body = (await res.json()) as {
      data: { siblings: { id: string; expenseAmount: number }[] };
    };
    expect(byId(body).data?.siblings).toEqual([
      expect.objectContaining({ id: 'srp-s1', expenseAmount: 2.002 }),
      expect.objectContaining({ id: 'srp-s2', expenseAmount: 1.001 }),
    ]);
  });

  test('an owner without a preferences row reads at the default scale as dev does', async () => {
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    expect((await expectParity(SHARED_PAIR)).viewer).toBe(200);
    expect((await expectParity(OWN_PAIR)).owner).toBe(200);
  });

  test('legs on a car that changed hands keep the leg owner currency as dev does', async () => {
    expect(await expectParity(MOVED)).toEqual({
      owner: 404,
      viewer: 404,
      editor: 404,
      coOwner: 200,
      stranger: 404,
      disabled: 401,
    });
    const res = await ctx.app.request(path(MOVED), { headers: { cookie: m.coOwner.cookie } });
    const body = (await res.json()) as { data: { groupTotal: number } };
    expect(body.data.groupTotal).toBe(10);
  });

  test('a financial split and a caller without access keep their status and body', async () => {
    const seen = await expectParity(FINANCIAL);
    expect(seen.owner).toBe(200);
    expect(seen.stranger).toBe(404);
    expect((await expectParity(STRANGERS)).owner).toBe(404);
    await denyEditorExpenseReads();
    const denied = await expectParity(SHARED_PAIR, [{ name: 'editor', cookie: m.editor.cookie }]);
    expect(denied.editor).toBe(403);
  });

  test('a missing group answers 404 for every caller', async () => {
    expect(await expectParity(MISSING)).toEqual({
      owner: 404,
      viewer: 404,
      editor: 404,
      coOwner: 404,
      stranger: 404,
      disabled: 401,
    });
  });

  test('a caller turned away never reads the legs', async () => {
    await denyEditorExpenseReads();
    const denials = [
      { cookie: m.stranger.cookie, groupId: SHARED_PAIR, status: 404 },
      { cookie: m.viewer.cookie, groupId: OWN_PAIR, status: 404 },
      { cookie: m.editor.cookie, groupId: SHARED_PAIR, status: 403 },
      { cookie: ctx.cookie, groupId: STRANGERS, status: 404 },
      { cookie: ctx.cookie, groupId: MISSING, status: 404 },
    ];
    for (const { cookie, groupId, status } of denials) {
      const trace = await traceRequest(async () =>
        ctx.app.request(path(groupId), { headers: { cookie } })
      );
      expect(trace.status).toBe(status);
      expect(trace.sql.filter((text) => FULL_LEG_READ.test(text))).toEqual([]);
    }
  });

  test('a currency change committed during the handler group check reads like dev', async () => {
    await resetSharedPairAtUsd();
    const viewerRead = (app: { request: TestApp['app']['request'] }) =>
      withCurrencyChangeAfterHandlerGroupCheck('BHD', () =>
        response(app, m.viewer.cookie, path(SHARED_PAIR))
      );
    const expected = await viewerRead(referenceApp);
    await resetSharedPairAtUsd();
    const actual = await viewerRead(ctx.app);
    expect(actual).toEqual(expected);
    expect(actual.status).toBe(200);
    const body = JSON.parse(actual.body) as { data: { groupTotal: number } };
    expect(body.data.groupTotal).toBe(30.03);
  });

  test('the owner currency and the legs stay separate reads at dev round trips', async () => {
    const successPaths: { cookie: string; groupId: string }[] = [
      ...callers
        .slice(0, 4)
        .flatMap(({ cookie }) => [SHARED_PAIR, THREE_LEGS].map((groupId) => ({ cookie, groupId }))),
      { cookie: ctx.cookie, groupId: OWN_PAIR },
      { cookie: ctx.cookie, groupId: FINANCIAL },
      { cookie: m.coOwner.cookie, groupId: MOVED },
    ];
    const check = async () => {
      for (const { cookie, groupId } of successPaths) {
        expect(await tripsOnBoth(cookie, groupId)).toEqual({ groupId, dev: 6, now: 6 });
        const trace = await traceRequest(async () =>
          ctx.app.request(path(groupId), { headers: { cookie } })
        );
        expect(trace.sql.filter((text) => PREFERENCES_READ.test(text))).toHaveLength(1);
        const legReads = trace.sql.filter((text) => FULL_LEG_READ.test(text));
        expect(legReads).toHaveLength(1);
        expect(legReads[0]).not.toContain('"user_preferences"');
      }
    };
    await check();
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    await check();
  });
});
