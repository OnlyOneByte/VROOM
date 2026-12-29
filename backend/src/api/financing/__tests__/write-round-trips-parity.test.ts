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
import { PreferencesRepository } from '../../settings/repository';
import { VehicleRepository } from '../../vehicles/repository';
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
type Mutation = (ctx: TestApp) => Promise<void>;

interface Race {
  after: 'authorization' | 'owner read' | 'unlocked currency read';
  mutate: Mutation;
}

interface Scenario {
  name: string;
  route: string;
  method: string;
  path: string;
  status: number;
  caller?: Caller;
  currency?: string | null;
  body?: unknown;
  race?: Race;
}

interface Outcome {
  status: number;
  body: string;
  tables: Record<string, unknown[]>;
  before: Record<string, unknown[]>;
  schedule: string;
  financing: string;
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

const preferencesSql =
  'INSERT INTO user_preferences (user_id, currency_unit, created_at, updated_at) VALUES (?, ?, ?, ?)';

async function seed(ctx: TestApp, currency: string | null): Promise<void> {
  const at = NOW_S - 400 * DAY_S;
  if (currency) await ctx.sql.run(preferencesSql, [OWNER, currency, at, at]);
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
    ['pay-d', OWNER, at + 120 * DAY_S, at + 120 * DAY_S, 'financing'],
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

const handOverToCoOwner: Mutation = async (ctx) => {
  await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [MEMBERS.coOwner, CAR]);
  await ctx.sql.run('UPDATE expenses SET user_id = ? WHERE vehicle_id = ? AND user_id = ?', [
    MEMBERS.coOwner,
    CAR,
    OWNER,
  ]);
  await ctx.sql.run(preferencesSql, [MEMBERS.coOwner, 'JPY', NOW_S, NOW_S]);
};

const switchOwnerToYen: Mutation = async (ctx) => {
  await ctx.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [OWNER]);
  await ctx.sql.run(
    'UPDATE vehicle_financing SET original_amount = original_amount / 100, payment_amount = payment_amount / 100'
  );
  await ctx.sql.run('UPDATE expenses SET expense_amount = expense_amount / 100 WHERE user_id = ?', [
    OWNER,
  ]);
};

const deleteTheCar: Mutation = async (ctx) => {
  await ctx.sql.run('DELETE FROM vehicles WHERE id = ?', [CAR]);
};

const restoreWithoutTheLoan: Mutation = async (ctx) => {
  await ctx.sql.run('DELETE FROM vehicle_financing WHERE id = ?', [LOAN]);
};

function mutateOnceAfter<T extends object, K extends keyof T>(
  target: T,
  method: K,
  mutate: () => Promise<void>
): { mockRestore(): void } {
  const original = target[method] as (...args: unknown[]) => Promise<unknown>;
  let done = false;
  const spy = spyOn(target, method as never) as unknown as {
    mockImplementation(fn: (...args: unknown[]) => Promise<unknown>): void;
    mockRestore(): void;
  };
  spy.mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const result = await original.apply(this, args);
    if (!done) {
      done = true;
      await mutate();
    }
    return result;
  });
  return spy;
}

function raceHook(ctx: TestApp, race: Race | undefined) {
  if (!race) return undefined;
  const mutate = () => race.mutate(ctx);
  if (race.after === 'authorization') return mutateOnceAfter(grants, 'loadResolver', mutate);
  if (race.after === 'owner read') {
    return mutateOnceAfter(VehicleRepository.prototype, 'findById', mutate);
  }
  return mutateOnceAfter(PreferencesRepository.prototype, 'moneyScale', mutate);
}

async function sentOnce(ctx: TestApp, app: Hono, cookie: string, scenario: Scenario) {
  let response: Response | undefined;
  const call = scenario.body === undefined ? {} : { body: scenario.body };
  const hook = raceHook(ctx, scenario.race);
  try {
    const trace = await traceRequest(async () => {
      response = await sendSweepCall(app, cookie, scenario.method, scenario.path, call);
      return response.clone() as Response;
    }, false);
    return { trace, res: response as Response };
  } finally {
    hook?.mockRestore();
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
    const read = async (path: string) => {
      const res = await sendSweepCall(app, owner.cookie, 'GET', path, {});
      return `${res.status} ${await res.text()}`;
    };
    await traceRequest(
      () => sendSweepCall(app, cookie, 'GET', `/api/v1/financing/${LOAN}/payments`, {}),
      false
    );
    const { trace, res } = await sentOnce(ctx, app, cookie, scenario);
    return {
      status: res.status,
      body: await res.text(),
      tables: await rowsById(ctx),
      before,
      schedule: await read(`/api/v1/financing/${LOAN}/payments?timeZone=${ZONE}`),
      financing: await read(`/api/v1/financing/vehicles/${CAR}/financing`),
      roundTrips: trace.roundTrips,
      sql: trace.sql,
    };
  } finally {
    ctx.close();
    setSystemTime();
  }
}

const LOCK_CLAUSE = /\bfor (key share|share|no key update|update)\b/gi;
const WRITE = /^(update|insert into|delete from) "(\w+)"/i;

function locksOf(text: string): string[] {
  const locks = [...text.matchAll(LOCK_CLAUSE)].map((clause) => {
    const tables = [...text.slice(0, clause.index).matchAll(/from "(\w+)"/gi)];
    return `for ${clause[1]?.toLowerCase()} ${tables.at(-1)?.[1]}`;
  });
  const written = WRITE.exec(text);
  return written ? [...locks, `${written[1]?.toLowerCase()} ${written[2]}`] : locks;
}

const lockOrder = (sql: readonly string[]) => sql.flatMap(locksOf);

const AUTHORIZATION_STATEMENTS = 3;
const DENIED_AT_AUTHORIZATION = new Set([403, 404]);

const paymentPath = (id = LOAN) => `/api/v1/financing/${id}/payment-amount`;
const payoffPath = (id = LOAN) => `/api/v1/financing/${id}/payoff`;
const deletePath = (id = LOAN) => `/api/v1/financing/${id}`;

const ROW_LOCKS = ON_POSTGRES ? ['for key share user_preferences'] : [];
const SETTINGS_THEN_LOAN = [...ROW_LOCKS, 'update vehicle_financing'];

const afterAuthorization = (mutate: Mutation): Race => ({ after: 'authorization', mutate });
const afterOwnerRead = (mutate: Mutation): Race => ({ after: 'owner read', mutate });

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
    make('a co-owner who cannot see the car', 403, { caller: 'blind' }),
    make('an editor', 403, { caller: 'editor' }),
    make('a viewer', 403, { caller: 'viewer' }),
    make('a stranger', 404, { caller: 'stranger' }),
    make('an unknown financing id', 404, { path: path('fin-missing') }),
    make('an empty financing id', 404, { path: path('') }),
    make('a handover to the co-owner after authorization', 200, {
      race: afterAuthorization(handOverToCoOwner),
    }),
    make('a switch to JPY after authorization', 200, {
      race: afterAuthorization(switchOwnerToYen),
    }),
    make('the car deleted after authorization', 404, {
      race: afterAuthorization(deleteTheCar),
    }),
    make('the loan restored away after authorization', 404, {
      race: afterAuthorization(restoreWithoutTheLoan),
    }),
    make('a handover to the co-owner after the owner read', 200, {
      race: afterOwnerRead(handOverToCoOwner),
    }),
    make('the car deleted after the owner read', 404, {
      race: afterOwnerRead(deleteTheCar),
    }),
  ];
};

const SCENARIOS: Scenario[] = [
  patch('the owner, USD', 200, {}),
  patch('the owner, JPY', 200, { currency: 'JPY', body: { paymentAmount: 41250 } }),
  patch('the owner, BHD', 200, { currency: 'BHD', body: { paymentAmount: 41.255 } }),
  patch('the owner without a settings row', 200, { currency: null }),
  patch('a co-owner of the car', 200, { caller: 'coOwner' }),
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
  patch('a handover to a JPY co-owner after authorization', 200, {
    body: { paymentAmount: 41250 },
    race: afterAuthorization(handOverToCoOwner),
  }),
  patch('a cents amount after a handover to a JPY co-owner', 400, {
    race: afterAuthorization(handOverToCoOwner),
  }),
  patch('a switch to JPY after authorization', 400, {
    race: afterAuthorization(switchOwnerToYen),
  }),
  patch('a switch to JPY after the unlocked currency read', 409, {
    race: { after: 'unlocked currency read', mutate: switchOwnerToYen },
  }),
  patch('a whole amount, switch to JPY after the unlocked currency read', 409, {
    body: { paymentAmount: 412 },
    race: { after: 'unlocked currency read', mutate: switchOwnerToYen },
  }),
  patch('the car deleted after authorization', 404, { race: afterAuthorization(deleteTheCar) }),
  patch('the loan restored away after authorization', 404, {
    race: afterAuthorization(restoreWithoutTheLoan),
  }),
  patch('too many decimals for JPY, the loan restored away after authorization', 404, {
    currency: 'JPY',
    race: afterAuthorization(restoreWithoutTheLoan),
  }),
  patch('a whole amount, switch to JPY after the owner read', 200, {
    body: { paymentAmount: 412 },
    race: afterOwnerRead(switchOwnerToYen),
  }),
  patch('a cents amount, switch to JPY after the owner read', 400, {
    race: afterOwnerRead(switchOwnerToYen),
  }),
  patch('a handover to a JPY co-owner after the owner read', 200, {
    race: afterOwnerRead(handOverToCoOwner),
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

const isRaced = (scenario: Scenario) => scenario.race !== undefined;

describe(`financing writes match dev on ${engine}`, () => {
  for (const scenario of SCENARIOS) {
    const label = `${scenario.method} ${scenario.route.split(' ')[1]}: ${scenario.name}`;

    test(`${label} returns ${scenario.status} with the same response bytes as dev`, () => {
      const { dev, current } = resultOf(scenario);
      expect(dev.status, dev.body).toBe(scenario.status);
      expect({ status: current.status, body: current.body }).toEqual({
        status: dev.status,
        body: dev.body,
      });
    });

    test(`${label} leaves the same rows, schedule and payoff bytes as dev`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.tables).toEqual(dev.tables);
      expect(current.schedule).toBe(dev.schedule);
      expect(current.financing).toBe(dev.financing);
    });

    test(`${label} reads nothing but dev's authorization statements before it passes`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.sql.slice(0, AUTHORIZATION_STATEMENTS)).toEqual(
        dev.sql.slice(0, AUTHORIZATION_STATEMENTS)
      );
      if (DENIED_AT_AUTHORIZATION.has(scenario.status) && !isRaced(scenario)) {
        expect(current.sql).toEqual(dev.sql);
      }
    });

    test(`${label} takes dev's locks, with dev's strength, in dev's order`, () => {
      const { dev, current } = resultOf(scenario);
      expect(lockOrder(current.sql)).toEqual(lockOrder(dev.sql));
    });

    test(`${label} sends dev's statements after authorization, in dev's order`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.sql).toEqual(dev.sql);
    });

    if (scenario.status !== 200 && !isRaced(scenario)) {
      test(`${label} writes nothing`, () => {
        const { current } = resultOf(scenario);
        const { syncState: _after, ...after } = current.tables;
        const { syncState: _before, ...before } = current.before;
        expect(after).toEqual(before);
      });
    }

    if (scenario.race) {
      test(`${label} reaches the handler after the raced change`, () => {
        const { dev, current } = resultOf(scenario);
        expect(dev.sql.length).toBeGreaterThan(AUTHORIZATION_STATEMENTS);
        expect(current.sql.length).toBeGreaterThan(AUTHORIZATION_STATEMENTS);
      });
    }
  }
});

const ownerUsd = (route: string) =>
  SCENARIOS.find((s) => s.route === route && s.name === 'the owner, USD') as Scenario;

describe(`financing write locks on ${engine}`, () => {
  test('the payment amount holds the owner settings row in key share, then writes the loan', () => {
    expect(lockOrder(resultOf(ownerUsd(PATCH)).current.sql)).toEqual([...SETTINGS_THEN_LOAN]);
  });

  for (const route of [PAYOFF, DELETE]) {
    test(`${route} writes the loan row, then the linked expenses, in one transaction`, () => {
      const { sql } = resultOf(ownerUsd(route)).current;
      expect(lockOrder(sql)).toEqual(['update vehicle_financing', 'update expenses']);
      const writes = sql.filter((text) => WRITE.test(text) || /^(begin|commit)\b/i.test(text));
      expect(writes.map((text) => text.split(' ')[0]?.toLowerCase())).toEqual([
        'begin',
        'update',
        'update',
        'commit',
      ]);
    });
  }
});

describe(`financing write round trips on ${engine}`, () => {
  for (const scenario of SCENARIOS.filter((s) => s.status === 200)) {
    test(`${scenario.route}, ${scenario.name}: the same round trips as dev`, () => {
      const { dev, current } = resultOf(scenario);
      expect(current.roundTrips).toBe(dev.roundTrips);
    });
  }

  for (const route of [PATCH, PAYOFF, DELETE]) {
    test(`${route}: the owner's write makes the budgeted round trips`, () => {
      const { current } = resultOf(ownerUsd(route));
      expect(current.roundTrips).toBe(budgets.routes[route]?.[engine] as number);
    });
  }

  test('the payoff detaches the owner payments, stamped past the latest one', () => {
    const { current } = resultOf(ownerUsd(PAYOFF));
    const expenses = current.tables.expenses as {
      id: string;
      source_id: string | null;
      updated_at: number | string;
    }[];
    expect(expenses.map((row) => [row.id, row.source_id])).toEqual([
      ['fuel-1', null],
      ['pay-a', null],
      ['pay-b', null],
      ['pay-c', LOAN],
      ['pay-d', null],
    ]);
    const stamps = expenses
      .filter((row) => ['pay-a', 'pay-b', 'pay-d'].includes(row.id))
      .map((row) => Number(row.updated_at));
    expect(stamps).toEqual([NOW_S + 3601, NOW_S + 3601, NOW_S + 3601]);
  });
});

const scenarioNamed = (route: string, name: string) =>
  SCENARIOS.find((s) => s.route === route && s.name === name) as Scenario;

const links = (outcome: Outcome) =>
  (outcome.tables.expenses as { id: string; user_id: string; source_id: string | null }[]).map(
    (row) => [row.id, row.user_id, row.source_id]
  );

describe(`financing write races land where dev's do on ${engine}`, () => {
  for (const route of [PAYOFF, DELETE]) {
    test(`${route}: a handover before the owner read detaches the recipient's payments on both`, () => {
      const { dev, current } = resultOf(
        scenarioNamed(route, 'a handover to the co-owner after authorization')
      );
      const detached = [
        ['fuel-1', MEMBERS.coOwner, null],
        ['pay-a', MEMBERS.coOwner, null],
        ['pay-b', MEMBERS.coOwner, null],
        ['pay-c', MEMBERS.coOwner, null],
        ['pay-d', MEMBERS.coOwner, null],
      ];
      expect(links(dev)).toEqual(detached);
      expect(links(current)).toEqual(detached);
    });

    test(`${route}: a handover after the owner read leaves the moved payments linked on both`, () => {
      const { dev, current } = resultOf(
        scenarioNamed(route, 'a handover to the co-owner after the owner read')
      );
      const linked = [
        ['fuel-1', MEMBERS.coOwner, null],
        ['pay-a', MEMBERS.coOwner, LOAN],
        ['pay-b', MEMBERS.coOwner, LOAN],
        ['pay-c', MEMBERS.coOwner, LOAN],
        ['pay-d', MEMBERS.coOwner, LOAN],
      ];
      expect(links(dev)).toEqual(linked);
      expect(links(current)).toEqual(linked);
    });
  }

  for (const route of [PATCH, PAYOFF, DELETE]) {
    test(`${route}: a loan restored away after authorization is 'Financing not found' on both`, () => {
      const { dev, current } = resultOf(
        scenarioNamed(route, 'the loan restored away after authorization')
      );
      for (const outcome of [dev, current]) {
        expect(outcome.status).toBe(404);
        expect(outcome.body).toContain('Financing not found');
      }
    });
  }

  test('a switch to JPY after the owner read stores the whole amount at the new scale on both', () => {
    const { dev, current } = resultOf(
      scenarioNamed(PATCH, 'a whole amount, switch to JPY after the owner read')
    );
    for (const outcome of [dev, current]) {
      expect(outcome.status).toBe(200);
      const [loan] = outcome.tables.financing as { payment_amount: number }[];
      expect(Number(loan?.payment_amount)).toBe(412);
    }
  });
});
