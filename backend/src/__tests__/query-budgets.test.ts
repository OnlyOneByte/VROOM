import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setPushSenderForTest, settlePushDeliveries } from '../api/push/push-service';
import { ROUTE_PERMISSIONS } from '../permissions/route-map';
import { createTestApp, ON_POSTGRES, requestAs } from '../test-helpers/http-client';
import { type QueryTrace, seedAuditData, traceRequest } from '../test-helpers/query-trace';
import { sendSweepCall } from '../test-helpers/route-bodies';
import { quietPush, sweepConfig, sweepRequests } from '../test-helpers/route-sweep';

const budgets: {
  expensesPerCar: number;
  margin: number;
  routes: Record<string, { sqlite: number; postgres: number }>;
} = await Bun.file(`${import.meta.dir}/../../query-budgets.json`).json();

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const HOW_TO_FIX =
  'See docs/conventions/QueryPerformance.md. Remove the extra queries, or change the budget in backend/query-budgets.json and say why in the PR.';

const traces: Record<string, QueryTrace> = {};

beforeAll(async () => {
  sweepConfig(true);
  setPushSenderForTest(quietPush);
  const ctx = await createTestApp();
  const data = await seedAuditData(ctx, budgets.expensesPerCar);
  expect(data.expenses).toBe(5 * budgets.expensesPerCar);
  for (const [key, method, path, call] of sweepRequests(data.members.editor.id)) {
    if (!budgets.routes[key]) continue;
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await (await sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {})).arrayBuffer();
    traces[key] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, path, call ?? {}),
      method === 'GET'
    );
  }
  await settlePushDeliveries();
}, 120_000);

afterAll(() => {
  setPushSenderForTest(null);
  sweepConfig(false);
});

test('every budgeted route is a mapped, signed-in route', () => {
  const traced = Object.keys(budgets.routes).filter((key) => !traces[key]);
  expect(traced, 'these budget keys are not swept routes in ROUTE_PERMISSIONS').toEqual([]);
  expect(Object.keys(budgets.routes).every((key) => key in ROUTE_PERMISSIONS)).toBe(true);
});

test('key routes stay within their database round-trip budget', () => {
  const problems: string[] = [];
  for (const [key, budget] of Object.entries(budgets.routes)) {
    const trace = traces[key];
    if (!trace) continue;
    const limit = budget[DB];
    if (trace.status >= 500) problems.push(`${key}: status ${trace.status}`);
    if (trace.roundTrips > limit) {
      const repeated = trace.repeated
        .slice(0, 3)
        .map((r) => `\n    ${r.times}x ${r.sql.slice(0, 120)}`)
        .join('');
      problems.push(
        `${key}: ${trace.roundTrips} round trips on ${DB}, budget ${limit}.${repeated ? ` Most repeated:${repeated}` : ''}`
      );
    } else if (trace.roundTrips < limit - budgets.margin) {
      problems.push(
        `${key}: ${trace.roundTrips} round trips on ${DB}, budget ${limit}. It got faster: lower its ${DB} budget to ${trace.roundTrips + budgets.margin}.`
      );
    }
  }
  expect(problems, HOW_TO_FIX).toEqual([]);
});
