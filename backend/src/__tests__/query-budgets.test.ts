import { afterAll, beforeAll, expect, test } from 'bun:test';
import { setPushSenderForTest, settlePushDeliveries } from '../api/push/push-service';
import { createTestApp, ON_POSTGRES, requestAs } from '../test-helpers/http-client';
import {
  AUDIT_CARS,
  type QueryTrace,
  seedAuditData,
  traceRequest,
} from '../test-helpers/query-trace';
import { type SweepCall, sendSweepCall } from '../test-helpers/route-bodies';
import { quietPush, sweepConfig, sweepRequests } from '../test-helpers/route-sweep';

type Budget = { sqlite: number; postgres: number; detached: number };

const budgets: {
  expensesPerCar: number;
  margin: number;
  routes: Record<string, Budget>;
} = await Bun.file(`${import.meta.dir}/../../query-budgets.json`).json();

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const HOW_TO_FIX =
  'See docs/conventions/QueryPerformance.md. Remove the extra queries, or change the budget in backend/query-budgets.json and say why in the PR.';

const FORM_SAVE: Record<string, (call: SweepCall, plainCarId: string) => SweepCall> = {
  'POST /api/v1/expenses': (call, plainCarId) => ({
    ...call,
    body: {
      ...(call.body as object),
      vehicleId: plainCarId,
      clientId: 'query-budget-form-save',
    },
  }),
};

const traces: Record<string, QueryTrace> = {};

beforeAll(async () => {
  sweepConfig(true);
  setPushSenderForTest(quietPush);
  const ctx = await createTestApp();
  const data = await seedAuditData(ctx, budgets.expensesPerCar);
  expect(data.expenses).toBe(AUDIT_CARS * budgets.expensesPerCar);
  for (const [key, method, path, swept] of sweepRequests(data.members.editor.id)) {
    if (!budgets.routes[key]) continue;
    const call = FORM_SAVE[key]?.(swept ?? {}, data.vehicleIds[1] as string) ?? swept ?? {};
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[key] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, path, call),
      method === 'GET'
    );
  }
  await settlePushDeliveries();
}, 120_000);

afterAll(() => {
  setPushSenderForTest(null);
  sweepConfig(false);
});

test('every budget names a swept route in ROUTE_PERMISSIONS', () => {
  const unknown = Object.keys(budgets.routes).filter((key) => !traces[key]);
  expect(unknown, 'these budget keys are not swept, signed-in routes').toEqual([]);
});

function overOrUnder(what: string, actual: number, limit: number, field: string): string | null {
  if (actual > limit) return `${what}: ${actual}, budget ${limit}.`;
  if (actual < limit - budgets.margin) {
    return `${what}: ${actual}, budget ${limit}. It got faster: lower "${field}" to ${actual + budgets.margin}.`;
  }
  return null;
}

test('key routes stay within their database round-trip budgets', () => {
  const problems: string[] = [];
  for (const [key, budget] of Object.entries(budgets.routes)) {
    const trace = traces[key];
    if (!trace) continue;
    if (trace.status >= 400) {
      problems.push(`${key}: status ${trace.status}; a budget must measure the success path`);
      continue;
    }
    const response = overOrUnder(
      `${key}: round trips before the response on ${DB}`,
      trace.roundTrips,
      budget[DB],
      DB
    );
    const detached = overOrUnder(
      `${key}: detached round trips after the response on ${DB}`,
      trace.detached,
      budget.detached,
      'detached'
    );
    const repeated = trace.repeated
      .slice(0, 3)
      .map((r) => `\n    ${r.times}x ${r.sql.slice(0, 120)}`)
      .join('');
    for (const line of [response, detached]) {
      if (line) problems.push(`${line}${repeated ? ` Most repeated:${repeated}` : ''}`);
    }
  }
  if (problems.length > 0) console.error(`${problems.join('\n')}\n${HOW_TO_FIX}`);
  expect(problems, HOW_TO_FIX).toEqual([]);
});
