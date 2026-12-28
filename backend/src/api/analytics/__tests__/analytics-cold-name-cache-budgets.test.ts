import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import type { Hono } from 'hono';
import {
  createTestApp,
  ON_POSTGRES,
  requestAs,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedAuditData, traceRequest } from '../../../test-helpers/query-trace';
import { type SweepCall, sendSweepCall } from '../../../test-helpers/route-bodies';
import { sweepConfig, sweepRequests } from '../../../test-helpers/route-sweep';
import { devAppBeside } from './analytics-dev-reference';

type Budget = { sqlite: number; postgres: number; detached: number };

const budgets: { expensesPerCar: number; routes: Record<string, Budget> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const NAME_CACHE_TTL_MS = 5_000;

const CHANGED = [
  'GET /api/v1/analytics/query/items',
  'GET /api/v1/analytics/quick-stats',
  'GET /api/v1/analytics/vehicle-health',
  'GET /api/v1/analytics/vehicle-tco',
  'GET /api/v1/analytics/vehicle-expenses',
];

interface Counts {
  warm: number;
  cold: number;
}

const measured: Record<string, { dev: Counts; final: Counts }> = {};

let ctx: TestApp;

function expireNameCache() {
  setSystemTime(new Date(Date.now() + NAME_CACHE_TTL_MS + 1));
}

async function roundTrips(app: Hono, cookie: string, path: string, call: SweepCall) {
  const send = () => sendSweepCall(app, cookie, 'GET', path, call);
  const me = () => sendSweepCall(app, cookie, 'GET', '/api/v1/auth/me', {});
  await traceRequest(me, false);
  const warm = await traceRequest(send, true);
  expireNameCache();
  await traceRequest(me, false);
  const cold = await traceRequest(send, false);
  expect(warm.status, path).toBe(200);
  expect(cold.status, path).toBe(200);
  return { warm: warm.roundTrips, cold: cold.roundTrips };
}

beforeAll(async () => {
  sweepConfig(true);
  ctx = await createTestApp();
  const data = await seedAuditData(ctx, budgets.expensesPerCar);
  const sweep = sweepRequests(data.members.editor.id);
  const { cookie } = await requestAs(ctx, ctx.user.id);
  const dev = devAppBeside(ctx.app);
  for (const key of CHANGED) {
    const swept = sweep.find(([sweptKey]) => sweptKey === key);
    if (!swept) throw new Error(`${key} is not in the route sweep`);
    const [, , path, call = {}] = swept;
    measured[key] = {
      dev: await roundTrips(dev, cookie, path, call),
      final: await roundTrips(ctx.app, cookie, path, call),
    };
  }
}, 120_000);

afterAll(() => {
  setSystemTime();
  sweepConfig(false);
  ctx.close();
});

test('each changed analytics read is budgeted at its round trips with the name cache expired', () => {
  const cold = Object.fromEntries(CHANGED.map((key) => [key, measured[key]?.final.cold]));
  const budgeted = Object.fromEntries(CHANGED.map((key) => [key, budgets.routes[key]?.[DB]]));
  expect(cold).toEqual(budgeted);
});

test('the expired name cache is the worst path, on dev and now', () => {
  for (const key of CHANGED) {
    const { dev, final } = measured[key] as { dev: Counts; final: Counts };
    expect(dev.cold, key).toBeGreaterThanOrEqual(dev.warm);
    expect(final.cold, key).toBeGreaterThanOrEqual(final.warm);
  }
});

test('round trips on dev and now, warm and with the name cache expired', () => {
  expect(measured).toEqual({
    'GET /api/v1/analytics/query/items': { dev: { warm: 4, cold: 4 }, final: { warm: 3, cold: 3 } },
    'GET /api/v1/analytics/quick-stats': { dev: { warm: 9, cold: 9 }, final: { warm: 3, cold: 3 } },
    'GET /api/v1/analytics/vehicle-health': {
      dev: { warm: 3, cold: 4 },
      final: { warm: 2, cold: 3 },
    },
    'GET /api/v1/analytics/vehicle-tco': { dev: { warm: 4, cold: 5 }, final: { warm: 2, cold: 3 } },
    'GET /api/v1/analytics/vehicle-expenses': {
      dev: { warm: 4, cold: 4 },
      final: { warm: 3, cold: 3 },
    },
  });
});
