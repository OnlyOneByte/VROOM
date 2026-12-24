import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { eq, getTableName, type Table } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  userPreferences,
  users,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { errorHandler } from '../../../middleware';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type QueryTrace, traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { DEFAULT_UNIT_PREFERENCES } from '../../../types';
import { minorUnitScale } from '../../../utils/money';
import { MONEY_CENTS_FIELDS } from '../../sync/money-rescale';
import { changeCurrencyInOnePipeline, updatePreferencesWithCurrency } from '../repository';
import { DEV_SHA, devUpdatePreferencesWithCurrency } from './reference/currency-change-dev';
import { devSettingsRoutes } from './reference/settings-routes-dev';

const OWNER = 'parity-owner';
const OTHER = 'parity-other';
const FROZEN_AT = Date.UTC(2025, 2, 30, 13, 45, 7);
const STEP_MS = 37_000;
const DAY = new Date(Date.UTC(2024, 5, 1));
const PINNED_TZ = 'Pacific/Auckland';

const RESCALED_TABLES = [
  vehicles,
  vehicleFinancing,
  insuranceTerms,
  insuranceClaims,
  insuranceCoverages,
  insuranceTermDiscounts,
  expenses,
  insuranceTermVehicles,
  reminders,
].map((table) => getTableName(table));

const TABLES: Record<string, Table> = {
  vehicles,
  vehicleFinancing,
  insurancePolicies,
  insuranceTerms,
  insuranceClaims,
  insuranceCoverages,
  insuranceTermDiscounts,
  insuranceTermVehicles,
  expenses,
  reminders,
  userPreferences,
};

type Row = Record<string, unknown>;

const STEPS: Record<string, unknown>[] = [
  { currencyUnit: 'JPY' },
  { currencyUnit: 'BHD', unitPreferences: { distanceUnit: 'kilometers' } },
  { currencyUnit: 'USD', businessMileageRate: 0.5 },
  { currencyUnit: 'EUR' },
  { currencyUnit: 'KWD', unitPreferences: { volumeUnit: 'liters' } },
  { currencyUnit: 'NOT-A-CURRENCY' },
  { currencyUnit: 'JPY' },
];

let ctx: TestApp | undefined;
let previousTz: string | undefined;

beforeAll(() => {
  previousTz = process.env.TZ;
  process.env.TZ = PINNED_TZ;
});
afterAll(() => {
  if (previousTz === undefined) delete process.env.TZ;
  else process.env.TZ = previousTz;
});
afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

const db = () => appContext().asyncDb;

const absolute = (amounts: unknown[]) => ({
  method: 'absolute',
  allocations: amounts.map((amount, i) => ({ vehicleId: `car-${'abc'[i % 3]}`, amount })),
});

const MALFORMED_SPLITS: Record<string, unknown> = {
  'r-string-amount': absolute(['500', 501]),
  'r-missing-amount': {
    method: 'absolute',
    allocations: [{ vehicleId: 'x' }, { vehicleId: 'y', amount: 900 }],
  },
  'r-not-an-object': { method: 'absolute', allocations: [5, { vehicleId: 'y', amount: 3 }] },
  'r-json-string-amount': JSON.stringify(absolute(['500', 501])),
};

const WELL_FORMED_SPLITS: [string, number | null, unknown][] = [
  ['r-absolute', 10001, absolute([3333, 3334, 3334])],
  ['r-no-total', null, absolute([501, 499])],
  ['r-fraction', 1000, absolute([333.5, 666.5])],
  ['r-fraction-no-total', null, absolute([100.25, 200.5])],
  ['r-off-total', 1000, absolute([333, 333])],
  ['r-negative', -500, absolute([-250, -250])],
  [
    'r-extra-keys',
    250,
    {
      note: 'kept',
      method: 'absolute',
      allocations: [
        { share: 'a', amount: 250, vehicleId: 'car-a' },
        { vehicleId: 'car-b', amount: 0 },
      ],
      tail: [1, 2],
    },
  ],
  ['r-even', 5005, { method: 'even', vehicleIds: ['car-a', 'car-b'] }],
  [
    'r-percentage',
    5005,
    { method: 'percentage', allocations: [{ vehicleId: 'a', percentage: 100 }] },
  ],
  ['r-array', 700, ['oops']],
  ['r-empty', 0, { method: 'absolute', allocations: [] }],
  ['r-plain', 4004, null],
  ['r-json-string', 1003, JSON.stringify(absolute([1001, 2]))],
  ['r-json-string-no-total', null, JSON.stringify(absolute([501, 499]))],
  [
    'r-json-string-extra-keys',
    250,
    JSON.stringify({
      note: 'kept',
      method: 'absolute',
      allocations: [
        { share: 'a', amount: 250, vehicleId: 'car-a' },
        { vehicleId: 'car-b', amount: 0 },
      ],
      tail: [1, { deep: [2, 3] }],
    }),
  ],
  ['r-json-string-even', 5005, JSON.stringify({ method: 'even', vehicleIds: ['car-a'] })],
  ['r-json-text', 900, 'plain words'],
];

async function seedOwner(owner: string, prefix: string): Promise<void> {
  const id = (name: string) => `${prefix}${name}`;
  await db().insert(userPreferences).values({
    userId: owner,
    currencyUnit: 'USD',
    unitPreferences: DEFAULT_UNIT_PREFERENCES,
    businessMileageRate: 0.67,
  });
  await db()
    .insert(vehicles)
    .values([
      {
        id: id('car-a'),
        userId: owner,
        make: 'A',
        model: 'One',
        year: 2020,
        purchasePrice: 2500050,
        salePrice: -1,
      },
      {
        id: id('car-b'),
        userId: owner,
        make: 'B',
        model: 'Two',
        year: 2021,
        purchasePrice: 999,
        salePrice: null,
      },
      { id: id('car-c'), userId: owner, make: 'C', model: 'Three', year: 2022, purchasePrice: 0 },
    ]);
  const expense = (
    name: string,
    car: string,
    amount: number,
    group?: string,
    total?: number | null
  ) => ({
    id: id(name),
    vehicleId: id(car),
    userId: owner,
    category: 'fuel',
    date: DAY,
    expenseAmount: amount,
    groupId: group ? id(group) : null,
    groupTotal: total ?? null,
    updatedAt: name.endsWith('future') ? new Date(Date.UTC(2100, 0, 1)) : DAY,
  });
  await db()
    .insert(expenses)
    .values([
      expense('e-1', 'car-a', 12345),
      expense('e-2', 'car-b', -6789),
      expense('e-3-future', 'car-c', 55),
      expense('g1-a', 'car-a', 3333, 'g-tie', 9999),
      expense('g1-b', 'car-b', 3333, 'g-tie', 9999),
      expense('g1-c', 'car-c', 3333, 'g-tie', 9999),
      expense('g2-a', 'car-a', -3367, 'g-neg', 10000),
      expense('g2-b', 'car-b', 6689, 'g-neg', 10000),
      expense('g2-c', 'car-c', 6678, 'g-neg', 10000),
      expense('g3-a', 'car-a', 4501, 'g-drift', 9003),
      expense('g3-b', 'car-b', 4499, 'g-drift', 9003),
      expense('g4-a', 'car-a', 1005, 'g-null', null),
      expense('g4-b', 'car-b', 2007, 'g-null', null),
    ]);
  await db()
    .insert(vehicleFinancing)
    .values({
      id: id('fin'),
      vehicleId: id('car-a'),
      provider: 'Bank',
      originalAmount: 1000050,
      termMonths: 36,
      startDate: DAY,
      paymentAmount: 37286,
      residualValue: -149,
    });
  await db()
    .insert(insurancePolicies)
    .values({ id: id('policy'), userId: owner, company: 'Co' });
  await db()
    .insert(insuranceTerms)
    .values({
      id: id('term'),
      policyId: id('policy'),
      startDate: DAY,
      endDate: new Date(Date.UTC(2025, 5, 1)),
      totalCost: 120055,
      monthlyCost: 10005,
      premiumTotal: 100005,
      feesTotal: 1005,
      refundTotal: 5,
    });
  await db()
    .insert(insuranceTermVehicles)
    .values([
      { termId: id('term'), vehicleId: id('car-a'), position: 0, premiumAmount: 50050 },
      { termId: id('term'), vehicleId: id('car-b'), position: 1, premiumAmount: 50051 },
      { termId: id('term'), vehicleId: id('car-c'), position: 2, premiumAmount: null },
    ]);
  await db()
    .insert(insuranceCoverages)
    .values({
      id: id('cov'),
      termId: id('term'),
      vehicleId: id('car-a'),
      code: 'rental',
      limitPerPerson: 5000005,
      limitPerDay: 3005,
      deductible: 50005,
    });
  await db()
    .insert(insuranceTermDiscounts)
    .values({ id: id('disc'), termId: id('term'), label: 'Multi-car', amount: 2505 });
  await db()
    .insert(insuranceClaims)
    .values({
      id: id('claim'),
      policyId: id('policy'),
      claimDate: DAY,
      claimType: 'collision',
      payoutAmount: -995,
    });
  const reminder = (name: string, amount: number | null, split: unknown) => ({
    id: id(name),
    userId: owner,
    name: 'R',
    type: 'expense',
    frequency: 'monthly',
    startDate: DAY,
    expenseAmount: amount,
    expenseSplitConfig: split as never,
  });
  await db()
    .insert(reminders)
    .values([
      ...WELL_FORMED_SPLITS.map(([name, amount, split]) => reminder(name, amount, split)),
      ...Object.entries(MALFORMED_SPLITS).map(([name, split]) => reminder(name, 900, split)),
    ]);
}

async function seedBoth(): Promise<TestApp> {
  setSystemTime(new Date(FROZEN_AT));
  const app = await createTestApp({ id: OWNER, email: 'owner@parity.test' });
  await db().insert(users).values({ id: OTHER, email: 'other@parity.test', displayName: 'Other' });
  await seedOwner(OWNER, '');
  await seedOwner(OTHER, 'other-');
  return app;
}

const keyOf = (row: Row) =>
  row.id === undefined ? `${row.termId ?? row.userId}/${row.vehicleId ?? ''}` : String(row.id);

async function snapshot(): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {};
  for (const [key, table] of Object.entries(TABLES)) {
    const rows = (await db()
      .select()
      .from(table as never)) as Row[];
    out[key] = rows.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  }
  return out;
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const isMalformed = (row: Row) =>
  Object.keys(MALFORMED_SPLITS).includes(String(row.id).replace(/^other-/, ''));

function apartFromMalformedSplits(tables: Record<string, Row[]>): Record<string, Row[]> {
  return {
    ...tables,
    reminders: (tables.reminders ?? []).map((row) =>
      isMalformed(row) ? { ...row, expenseSplitConfig: 'left as stored' } : row
    ),
  };
}

async function malformedSplits(): Promise<Record<string, unknown>> {
  const rows = (await snapshot()).reminders ?? [];
  return Object.fromEntries(
    rows.filter(isMalformed).map((row) => [row.id, json(row.expenseSplitConfig)])
  );
}

const warmApp = () => (ctx as TestApp).app;
const warmCookie = () => (ctx as TestApp).cookie;

const devApp = new Hono();
devApp.onError(errorHandler);
devApp.route('/api/v1/settings', devSettingsRoutes);

const putSettings = (app: Hono, cookie: string, body: Record<string, unknown>) =>
  sendSweepCall(app, cookie, 'PUT', '/api/v1/settings', { body });

async function answer(res: Response) {
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: await res.text(),
  };
}

async function runSteps(send: (body: Record<string, unknown>) => Promise<unknown>) {
  const results: unknown[] = [];
  for (const [i, body] of STEPS.entries()) {
    setSystemTime(new Date(FROZEN_AT + (i + 1) * STEP_MS));
    await sendSweepCall(warmApp(), warmCookie(), 'GET', '/api/v1/auth/me', {});
    const response = await send(body);
    results.push({ body, response, tables: apartFromMalformedSplits(await snapshot()) });
  }
  return results;
}

async function devRun() {
  const app = await seedBoth();
  ctx = app;
  const results = await runSteps(async (body) =>
    answer(await putSettings(devApp, app.cookie, body))
  );
  app.close();
  ctx = undefined;
  return results;
}

const updatedTables = (statement: string) =>
  RESCALED_TABLES.filter((name) => statement.includes(`update "${name}"`));

function expectWriteShape(trace: QueryTrace): void {
  const writes = trace.sql.map(updatedTables).filter((tables) => tables.length > 0);
  expect(writes).toEqual(ON_POSTGRES ? [RESCALED_TABLES] : RESCALED_TABLES.map((name) => [name]));
  const order = RESCALED_TABLES.map((name) =>
    (trace.sql.find((text) => text.includes(`update "${name}"`)) ?? '').indexOf(`update "${name}"`)
  );
  expect(order).toEqual([...order].sort((a, b) => a - b));
  const touchingReminders = trace.sql.filter((text) => text.includes('"reminders"'));
  expect(touchingReminders.every((text) => text.includes('update "reminders"'))).toBe(true);
}

function expectedRoundTrips(rescales: boolean, accepted: boolean): number {
  if (!accepted) return 1;
  if (ON_POSTGRES) return 3;
  return rescales ? 15 : 6;
}

async function routeRun() {
  const app = await seedBoth();
  ctx = app;
  const seeded = await malformedSplits();
  expect(Object.keys(seeded)).toHaveLength(2 * Object.keys(MALFORMED_SPLITS).length);
  let current = 'USD';
  const results = await runSteps(async (body) => {
    let response: unknown;
    const trace = await traceRequest(async () => {
      const res = await putSettings(app.app, app.cookie, body);
      response = await answer(res.clone() as Response);
      return res;
    }, false);
    const code = String(body.currencyUnit);
    const accepted = trace.status === 200;
    const rescales = accepted && minorUnitScale(current) !== minorUnitScale(code);
    if (accepted) current = code;
    expect(trace.roundTrips).toBe(expectedRoundTrips(rescales, accepted));
    if (rescales) expectWriteShape(trace);
    return response;
  });
  expect(await malformedSplits()).toEqual(seeded);
  return results;
}

describe(`a currency change answers and stores exactly what dev ${DEV_SHA.slice(0, 7)} did`, () => {
  test(
    'every HTTP response and every money table, for both accounts, after each step',
    async () => {
      const dev = await devRun();
      const now = await routeRun();
      expect(now).toEqual(dev);
    },
    SETUP_TIMEOUT_MS * 2
  );
});

const OFF_TOTAL = /(^|-)r-off-total$/;

function moneyOf(tables: Record<string, Row[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, rows] of Object.entries(tables)) {
    if (key === 'userPreferences') continue;
    const money = rows
      .filter((row) => !OFF_TOTAL.test(String(row.id)))
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([name]) => MONEY_CENTS_FIELDS.has(name) || name === 'expenseSplitConfig'
          )
        )
      );
    const totals: Record<string, number> = {};
    for (const row of money) {
      for (const [name, value] of Object.entries(row)) {
        if (typeof value === 'number') totals[name] = (totals[name] ?? 0) + value;
      }
    }
    out[key] = { rows: json(money), totals };
  }
  return out;
}

describe('a JPY to USD and back round trip', () => {
  test(
    'leaves every money value, split allocation and total of both accounts as it was, apart from a split that does not add up to its amount',
    async () => {
      const app = await seedBoth();
      ctx = app;
      const change = async (currencyUnit: string) => {
        const res = await putSettings(app.app, app.cookie, { currencyUnit });
        expect(res.status).toBe(200);
      };
      await change('JPY');
      await db()
        .update(userPreferences)
        .set({ currencyUnit: 'JPY' })
        .where(eq(userPreferences.userId, OTHER));
      const before = moneyOf(await snapshot());
      await change('USD');
      expect(moneyOf(await snapshot())).not.toEqual(before);
      await change('JPY');
      expect(moneyOf(await snapshot())).toEqual(before);
    },
    SETUP_TIMEOUT_MS
  );
});

const BULK_ROWS = 400;
const PIPELINE_BINDS = 16;
const LOCK_BINDS = 9;

async function addBulkRows(): Promise<void> {
  await db()
    .insert(expenses)
    .values(
      Array.from({ length: BULK_ROWS }, (_, i) => ({
        id: `bulk-e-${i}`,
        vehicleId: 'car-a',
        userId: OWNER,
        category: 'fuel',
        date: DAY,
        expenseAmount: 1000 + i,
        groupId: `bulk-g-${i % 50}`,
        groupTotal: 9999,
      }))
    );
  await db()
    .insert(reminders)
    .values(
      Array.from({ length: BULK_ROWS / 4 }, (_, i) => ({
        id: `bulk-r-${i}`,
        userId: OWNER,
        name: 'R',
        type: 'expense',
        frequency: 'monthly',
        startDate: DAY,
        expenseAmount: 1001,
        expenseSplitConfig: absolute([500, 501]) as never,
      }))
    );
}

const highestBind = (text: string) =>
  Math.max(0, ...[...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));

describe.if(ON_POSTGRES)('the one-pipeline change on Postgres', () => {
  test(
    'sends the same statements with the same fixed number of binds whatever the account holds',
    async () => {
      const traced = async (bulk: boolean) => {
        const app = await seedBoth();
        ctx = app;
        if (bulk) await addBulkRows();
        const trace = await traceRequest(
          () => putSettings(app.app, app.cookie, { currencyUnit: 'JPY' }),
          false
        );
        expect(trace.status).toBe(200);
        app.close();
        ctx = undefined;
        return trace.sql;
      };
      const small = await traced(false);
      const large = await traced(true);
      expect(large).toEqual(small);
      const write = small.find((text) => text.includes('update "expenses"')) ?? '';
      expect(highestBind(write)).toBe(PIPELINE_BINDS);
      const lock = small.find((text) => text.includes('for no key update')) ?? '';
      expect(highestBind(lock)).toBe(LOCK_BINDS);
    },
    SETUP_TIMEOUT_MS * 2
  );

  test(
    'writes nothing when the currency it was given is no longer the stored one',
    async () => {
      const app = await seedBoth();
      ctx = app;
      await app.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
        OWNER,
      ]);
      const before = await snapshot();
      const changed = await changeCurrencyInOnePipeline(db(), OWNER, 'USD', {
        currencyUnit: 'BHD',
      });
      expect(changed).toBeNull();
      expect(await snapshot()).toEqual(before);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'with a stale currency it falls back to the locked change and rescales from the stored one',
    async () => {
      const seed = async () => {
        const app = await seedBoth();
        ctx = app;
        await app.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
          OWNER,
        ]);
        setSystemTime(new Date(FROZEN_AT + STEP_MS));
      };
      await seed();
      const want = json(
        await devUpdatePreferencesWithCurrency(db(), OWNER, { currencyUnit: 'BHD' })
      );
      const wantTables = apartFromMalformedSplits(await snapshot());
      ctx?.close();
      await seed();
      const got = json(
        await updatePreferencesWithCurrency(db(), OWNER, { currencyUnit: 'BHD' }, 'USD')
      );
      expect(got).toEqual(want);
      expect(apartFromMalformedSplits(await snapshot())).toEqual(wantTables);
    },
    SETUP_TIMEOUT_MS * 2
  );
});
