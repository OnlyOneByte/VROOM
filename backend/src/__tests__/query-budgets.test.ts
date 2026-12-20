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
  'POST /api/v1/expenses/import': (call, plainCarId) => ({
    ...call,
    body: { csv: importFile(plainCarId, IMPORT_ROWS) },
  }),
};

const IMPORT_ROWS = 20;

function importFile(carId: string, rows: number): string {
  const lines = Array.from(
    { length: rows },
    (_, i) => `2024-06-${String(i + 1).padStart(2, '0')},${carId},misc,${10 + i}`
  );
  return ['date,vehicle,category,amount', ...lines].join('\n');
}

const MEMBER_SAVE = 'POST /api/v1/expenses (car-share member)';
const CURRENCY_CHANGE = 'PUT /api/v1/settings (currency change)';
const LANDING = 'GET /api/v1/analytics/query';
const LANDING_CHART = `${LANDING} (landing chart)`;
const LANDING_PARAMS = '&compare=prevPeriod&annotations=services,trips';

const traces: Record<string, QueryTrace> = {};

beforeAll(async () => {
  sweepConfig(true);
  setPushSenderForTest(quietPush);
  const ctx = await createTestApp();
  const data = await seedAuditData(ctx, budgets.expensesPerCar);
  expect(data.expenses).toBe(AUDIT_CARS * budgets.expensesPerCar);
  const sweep = sweepRequests(data.members.editor.id);
  const formSave = sweep.find(([key]) => FORM_SAVE[key])?.[3] ?? {};
  const member = await requestAs(ctx, data.members.editor.id);
  const memberSave = {
    ...formSave,
    body: { ...(formSave.body as object), vehicleId: data.sharedId, clientId: 'member-form-save' },
  };
  await traceRequest(
    () => sendSweepCall(ctx.app, member.cookie, 'GET', '/api/v1/auth/me', {}),
    false
  );
  traces[MEMBER_SAVE] = await traceRequest(
    () => sendSweepCall(ctx.app, member.cookie, 'POST', '/api/v1/expenses', memberSave),
    false
  );
  for (const [key, method, path, swept] of sweep) {
    if (!budgets.routes[key]) continue;
    const call = FORM_SAVE[key]?.(swept ?? {}, data.vehicleIds[1] as string) ?? swept ?? {};
    const { cookie } = await requestAs(ctx, ctx.user.id);
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[key] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, path, call),
      method === 'GET'
    );
    if (key !== LANDING) continue;
    await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    traces[LANDING_CHART] = await traceRequest(
      () => sendSweepCall(ctx.app, cookie, method, `${path}${LANDING_PARAMS}`, call),
      true
    );
  }
  const { cookie } = await requestAs(ctx, ctx.user.id);
  await traceRequest(() => sendSweepCall(ctx.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  traces[CURRENCY_CHANGE] = await traceRequest(
    () =>
      sendSweepCall(ctx.app, cookie, 'PUT', '/api/v1/settings', { body: { currencyUnit: 'BHD' } }),
    false
  );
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

function mostRepeated(sql: string[]): string {
  const times = new Map<string, number>();
  for (const text of sql) times.set(text, (times.get(text) ?? 0) + 1);
  const lines = [...times]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([text, n]) => `\n    ${n}x ${text.slice(0, 120)}`);
  return lines.length > 0 ? ` Most repeated:${lines.join('')}` : '';
}

function overOrUnder(
  what: string,
  actual: number,
  limit: number,
  field: string,
  sql: string[]
): string | null {
  if (actual > limit) return `${what}: ${actual}, budget ${limit}.${mostRepeated(sql)}`;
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
      DB,
      trace.sql
    );
    const detached = overOrUnder(
      `${key}: detached round trips after the response on ${DB}`,
      trace.detached,
      budget.detached,
      'detached',
      trace.detachedSql
    );
    for (const line of [response, detached]) if (line) problems.push(line);
  }
  if (problems.length > 0) console.error(`${problems.join('\n')}\n${HOW_TO_FIX}`);
  expect(problems, HOW_TO_FIX).toEqual([]);
});
