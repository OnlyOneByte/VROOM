import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Hono } from 'hono';
import { appContext } from '../../../app-context';
import * as grants from '../../../permissions/grants';
import {
  createTestApp,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { routes } from '../routes';
import { devApp, financingApp } from './reference/dev-app';

const NOW = new Date('2025-06-15T12:00:00.000Z');
const NOW_S = NOW.getTime() / 1000;
const DAY_S = 86_400;
const OWNER = 'fin-owner';
const CAR = 'fin-car';
const LOAN = 'fin-loan';
const ZONE = 'America/New_York';
const MEMBERS = {
  coOwner: 'fin-co-owner',
  editor: 'fin-editor',
  viewer: 'fin-viewer',
  stranger: 'fin-stranger',
  blind: 'fin-blind',
} as const;

const PATCH = 'PATCH /api/v1/financing/:financingId/payment-amount';
const PAYOFF = 'PUT /api/v1/financing/:financingId/payoff';
const DELETE = 'DELETE /api/v1/financing/:financingId';

type Caller = 'owner' | keyof typeof MEMBERS;

interface Scenario {
  name: string;
  route: string;
  method: string;
  path: string;
  status: number;
  caller?: Caller;
  currency?: string | null;
  body?: unknown;
  noCarAtCheck?: boolean;
}

interface Outcome {
  status: number;
  body: unknown;
  tables: Record<string, unknown[]>;
  before: Record<string, unknown[]>;
  schedule: unknown;
  financing: unknown;
  roundTrips: number;
  sql: string[];
}

const budgets: { routes: Record<string, { sqlite: number; postgres: number }> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();

const currentApp = financingApp(routes);

const TABLES: Record<string, string> = {
  financing: 'SELECT * FROM vehicle_financing',
  expenses: 'SELECT * FROM expenses',
  preferences: 'SELECT * FROM user_preferences',
  syncState: 'SELECT * FROM sync_state',
};

const keyOf = (row: Record<string, unknown>) => String(row.id ?? row.user_id);

async function rowsById(ctx: TestApp): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, query] of Object.entries(TABLES)) {
    const rows = (await ctx.sql.all(query)) as Record<string, unknown>[];
    out[name] = [...rows].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  }
  return out;
}

async function seedMember(ctx: TestApp, id: string, level: string, role?: string): Promise<void> {
  const db = appContext().asyncDb;
  await ctx.sql.run(
    "INSERT INTO users (id, email, display_name, created_at, updated_at) VALUES (?, ?, 'Member', ?, ?)",
    [id, `${id}@fin.test`, NOW_S - 30 * DAY_S, NOW_S - 30 * DAY_S]
  );
  await grants.assignServerRole(db, id, 'member');
  if (level === 'none') return;
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, 'accepted', ?)",
    [`share-${id}`, CAR, OWNER, id, level, `${id}@fin.test`]
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${id}`, id, role ?? grants.shareRoleId(level as 'viewer' | 'editor'), CAR, OWNER]
  );
}

const expenseSql =
  'INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, source_type, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

async function seed(ctx: TestApp, currency: string | null): Promise<void> {
  const at = NOW_S - 400 * DAY_S;
  if (currency) {
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, currency_unit, created_at, updated_at) VALUES (?, ?, ?, ?)',
      [OWNER, currency, at, at]
    );
  }
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year, created_at, updated_at) VALUES (?, ?, 'Toyota', 'Camry', 2022, ?, ?)",
    [CAR, OWNER, at, at]
  );
  await ctx.sql.run(
    "INSERT INTO vehicle_financing (id, vehicle_id, financing_type, provider, original_amount, apr, term_months, start_date, payment_amount, payment_frequency, created_at, updated_at) VALUES (?, ?, 'loan', 'Parity Bank', 2000000, 6, 60, ?, 38000, 'monthly', ?, ?)",
    [LOAN, CAR, at, at, at]
  );
  await seedMember(ctx, MEMBERS.coOwner, 'viewer', grants.builtInRoleId('co_owner'));
  await seedMember(ctx, MEMBERS.editor, 'editor');
  await seedMember(ctx, MEMBERS.viewer, 'viewer');
  await seedMember(ctx, MEMBERS.stranger, 'none');
  await seedMember(ctx, MEMBERS.blind, 'viewer', grants.builtInRoleId('co_owner'));
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('po-blind', ?, 'vehicle', ?, 'vehicle.read', 'deny')",
    [MEMBERS.blind, CAR]
  );
  const payments: [string, string, number, number, string | null][] = [
    ['pay-b', OWNER, at + 31 * DAY_S, at + 31 * DAY_S, 'financing'],
    ['pay-a', OWNER, at + 59 * DAY_S, NOW_S + 3600, 'financing'],
    ['pay-c', MEMBERS.coOwner, at + 90 * DAY_S, at + 90 * DAY_S, 'financing'],
    ['fuel-1', OWNER, at + 95 * DAY_S, at + 95 * DAY_S, null],
  ];
  for (const [id, userId, date, updatedAt, sourceType] of payments) {
    await ctx.sql.run(expenseSql, [
      id,
      CAR,
      userId,
      userId,
      sourceType ? 'financial' : 'fuel',
      date,
      38000,
      sourceType,
      sourceType ? LOAN : null,
      date,
      updatedAt,
    ]);
  }
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function sentOnce(app: Hono, cookie: string, scenario: Scenario) {
  let response: Response | undefined;
  const call = scenario.body === undefined ? {} : { body: scenario.body };
  const hidden = scenario.noCarAtCheck
    ? spyOn(grants, 'carAtCheck').mockReturnValue(undefined)
    : undefined;
  try {
    const trace = await traceRequest(async () => {
      response = await sendSweepCall(app, cookie, scenario.method, scenario.path, call);
      return response.clone() as Response;
    }, false);
    return { trace, res: response as Response };
  } finally {
    hidden?.mockRestore();
  }
}

async function outcomeOf(app: Hono, scenario: Scenario): Promise<Outcome> {
  setSystemTime(NOW);
  const ctx = await createTestApp({ id: OWNER, email: 'owner@fin.test' });
  try {
    await seed(ctx, scenario.currency === undefined ? 'USD' : scenario.currency);
    const before = await rowsById(ctx);
    const callerId =
      !scenario.caller || scenario.caller === 'owner' ? OWNER : MEMBERS[scenario.caller];
    const { cookie } = await requestAs(ctx, callerId);
    const owner = await requestAs(ctx, OWNER);
    const read = (path: string) => sendSweepCall(currentApp, owner.cookie, 'GET', path, {});
    await traceRequest(
      () => sendSweepCall(app, cookie, 'GET', `/api/v1/financing/${LOAN}/payments`, {}),
      false
    );
    const { trace, res } = await sentOnce(app, cookie, scenario);
    return {
      status: res.status,
      body: await bodyOf(res),
      tables: await rowsById(ctx),
      before,
      schedule: await bodyOf(await read(`/api/v1/financing/${LOAN}/payments?timeZone=${ZONE}`)),
      financing: await bodyOf(await read(`/api/v1/financing/vehicles/${CAR}/financing`)),
      roundTrips: trace.roundTrips,
      sql: trace.sql,
    };
  } finally {
    ctx.close();
    setSystemTime();
  }
}

const LOCKING = /\bfor (key share|share|no key update|update)\b/i;

function lockOrder(sql: readonly string[]): string[] {
  const order: string[] = [];
  for (const text of sql) {
    if (LOCKING.test(text) && text.includes('from "user_preferences"')) {
      order.push('user_preferences');
    }
    const written = /^(update|insert into|delete from) "(\w+)"/i.exec(text)?.[2];
    if (written) order.push(written);
  }
  return order;
}

const beforeTransaction = (sql: readonly string[]) =>
  sql.slice(
    0,
    sql.findIndex((text) => /^begin\b/i.test(text))
  );

const AUTHORIZATION_STATEMENTS = 3;
const DENIED_AT_AUTHORIZATION = new Set([403, 404]);

const paymentPath = (id = LOAN) => `/api/v1/financing/${id}/payment-amount`;
const payoffPath = (id = LOAN) => `/api/v1/financing/${id}/payoff`;
const deletePath = (id = LOAN) => `/api/v1/financing/${id}`;

const patch = (name: string, status: number, extra: Partial<Scenario>): Scenario => ({
  name,
  route: PATCH,
  method: 'PATCH',
  path: paymentPath(),
  status,
  body: { paymentAmount: 412.5 },
  ...extra,
});

const deactivating = (route: string, method: string, path: (id?: string) => string) => {
  const make = (name: string, status: number, extra: Partial<Scenario> = {}): Scenario => ({
    name,
    route,
    method,
    path: path(),
    status,
    ...extra,
  });
  return [
    make('the owner, USD', 200),
    make('the owner, BHD', 200, { currency: 'BHD' }),
    make('the owner without a settings row', 200, { currency: null }),
    make('a co-owner of the car', 200, { caller: 'coOwner' }),
    make('the owner, with no car in the grant snapshot', 200, { noCarAtCheck: true }),
    make('a co-owner who cannot see the car', 403, { caller: 'blind' }),
    make('an editor', 403, { caller: 'editor' }),
    make('a viewer', 403, { caller: 'viewer' }),
    make('a stranger', 404, { caller: 'stranger' }),
    make('an unknown financing id', 404, { path: path('fin-missing') }),
    make('an empty financing id', 404, { path: path('') }),
  ];
};

const SCENARIOS: Scenario[] = [
  patch('the owner, USD', 200, {}),
  patch('the owner, JPY', 200, { currency: 'JPY', body: { paymentAmount: 41250 } }),
  patch('the owner, BHD', 200, { currency: 'BHD', body: { paymentAmount: 41.255 } }),
  patch('the owner without a settings row', 200, { currency: null }),
  patch('a co-owner of the car', 200, { caller: 'coOwner' }),
  patch('the owner, with no car in the grant snapshot', 200, { noCarAtCheck: true }),
  patch('a co-owner who cannot see the car', 403, { caller: 'blind' }),
  patch('an editor', 403, { caller: 'editor' }),
  patch('a viewer', 403, { caller: 'viewer' }),
  patch('a stranger', 404, { caller: 'stranger' }),
  patch('an unknown financing id', 404, { path: paymentPath('fin-missing') }),
  patch('a zero amount', 400, { body: { paymentAmount: 0 } }),
  patch('a negative amount', 400, { body: { paymentAmount: -5 } }),
  patch('a non-number amount', 400, { body: { paymentAmount: 'abc' } }),
  patch('a missing amount', 400, { body: {} }),
  patch('an amount over the maximum', 400, { body: { paymentAmount: 1e12 } }),
  patch('too many decimals for JPY', 400, { currency: 'JPY', body: { paymentAmount: 412.5 } }),
  patch('a stranger with an invalid amount', 400, {
    caller: 'stranger',
    body: { paymentAmount: 0 },
  }),
  ...deactivating(PAYOFF, 'PUT', payoffPath),
  ...deactivating(DELETE, 'DELETE', deletePath),
];

const engine = ON_POSTGRES ? 'postgres' : 'sqlite';
const results = new Map<Scenario, { dev: Outcome; current: Outcome }>();
const processZone = process.env.TZ;

beforeAll(async () => {
  process.env.TZ = 'UTC';
  for (const scenario of SCENARIOS) {
    results.set(scenario, {
      dev: await outcomeOf(devApp, scenario),
      current: await outcomeOf(currentApp, scenario),
    });
  }
}, SETUP_TIMEOUT_MS * 10);

afterAll(() => {
  if (processZone === undefined) delete process.env.TZ;
  else process.env.TZ = processZone;
});

const resultOf = (scenario: Scenario) =>
  results.get(scenario) as { dev: Outcome; current: Outcome };

const comparable = ({ status, body, tables, schedule, financing }: Outcome) => ({
  status,
  body,
  tables,
  schedule,
  financing,
});

describe(`financing writes match dev on ${engine}`, () => {
  for (const scenario of SCENARIOS) {
    const label = `${scenario.method} ${scenario.route.split(' ')[1]}: ${scenario.name}`;

    test(`${label} returns ${scenario.status} with the same response, rows, schedule and payoff as dev`, () => {
      const { dev, current } = resultOf(scenario);
      expect(dev.status, JSON.stringify(dev.body)).toBe(scenario.status);
      expect(comparable(current)).toEqual(comparable(dev));
    });

    test(`${label} reads nothing but dev's authorization statements before it passes`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.sql.slice(0, AUTHORIZATION_STATEMENTS)).toEqual(
        dev.sql.slice(0, AUTHORIZATION_STATEMENTS)
      );
      if (DENIED_AT_AUTHORIZATION.has(scenario.status)) expect(current.sql).toEqual(dev.sql);
    });

    test(`${label} takes dev's locks in dev's order`, () => {
      const { dev, current } = resultOf(scenario);
      expect(lockOrder(current.sql)).toEqual(lockOrder(dev.sql));
    });

    if (scenario.status !== 200) {
      test(`${label} writes nothing`, () => {
        const { current } = resultOf(scenario);
        const { syncState: _after, ...after } = current.tables;
        const { syncState: _before, ...before } = current.before;
        expect(after).toEqual(before);
      });
    }
  }
});

describe(`financing write round trips on ${engine}`, () => {
  const fastPaths = SCENARIOS.filter(
    (s) => s.status === 200 && s.currency !== null && !s.noCarAtCheck
  );
  for (const scenario of fastPaths) {
    test(`${scenario.route}, ${scenario.name}: fewer round trips than dev, at the budget`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.roundTrips).toBeLessThan(dev.roundTrips);
      expect(current.roundTrips).toBe(budgets.routes[scenario.route]?.[engine] as number);
    });
  }

  for (const scenario of SCENARIOS.filter((s) => s.noCarAtCheck)) {
    test(`${scenario.route}, ${scenario.name}: makes dev's reads after authorization`, () => {
      const { dev, current } = resultOf(scenario);
      expect(beforeTransaction(current.sql)).toEqual(beforeTransaction(dev.sql));
    });
  }

  test('the payoff detaches the owner payments, stamped past the latest one', () => {
    const scenario = SCENARIOS.find((s) => s.route === PAYOFF && s.name === 'the owner, USD');
    const { current } = resultOf(scenario as Scenario);
    const expenses = current.tables.expenses as { id: string; source_id: string | null }[];
    expect(expenses.map((row) => [row.id, row.source_id])).toEqual([
      ['fuel-1', null],
      ['pay-a', null],
      ['pay-b', null],
      ['pay-c', LOAN],
    ]);
  });
});
