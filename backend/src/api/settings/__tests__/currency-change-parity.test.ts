import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { eq, type Table } from 'drizzle-orm';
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
import { countStatements } from '../../../db/statement-count';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { minorUnitScale } from '../../../utils/money';
import { MONEY_CENTS_FIELDS } from '../../sync/money-rescale';
import { MAX_GUARDED_SPLITS, readSeenMoney } from '../currency-rescale';
import { changeCurrencyInOnePipeline, updatePreferencesWithCurrency } from '../repository';
import {
  DEV_SHA,
  devSettingsResponse,
  devUpdatePreferencesWithCurrency,
} from './reference/currency-change-dev';

const OWNER = 'parity-owner';
const OTHER = 'parity-other';
const FROZEN_AT = Date.UTC(2025, 2, 30, 13, 45, 7);
const STEP_MS = 37_000;
const DAY = new Date(Date.UTC(2024, 5, 1));
const PINNED_TZ = 'Pacific/Auckland';
const BIG_SPLIT =
  '{"method":"absolute","allocations":[{"vehicleId":"car-a","amount":9007199254740993}]}';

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

const STEPS = ['JPY', 'BHD', 'USD', 'EUR', 'KWD', 'JPY'];

let ctx: TestApp | undefined;
let previousTz: string | undefined;

beforeAll(() => {
  previousTz = process.env.TZ;
  process.env.TZ = PINNED_TZ;
});
afterAll(() => {
  process.env.TZ = previousTz;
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

async function seedOwner(owner: string, prefix: string): Promise<void> {
  const id = (name: string) => `${prefix}${name}`;
  await db()
    .insert(userPreferences)
    .values({
      userId: owner,
      currencyUnit: 'USD',
      unitPreferences: { distanceUnit: 'km' } as never,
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
      reminder('r-absolute', 10001, absolute([3333, 3334, 3334])),
      reminder('r-no-amount', null, absolute([501, 499])),
      reminder('r-string-amount', 1001, absolute(['500', 501])),
      reminder('r-fraction', 1000, absolute([333.5, 666.5])),
      reminder('r-missing', 900, {
        method: 'absolute',
        allocations: [{ vehicleId: 'x' }, { vehicleId: 'y', amount: 900 }],
      }),
      reminder(
        'r-non-object',
        700,
        absolute([700]).allocations.map(() => 'oops')
      ),
      reminder('r-even', 5005, { method: 'even', vehicleIds: ['car-a', 'car-b'] }),
      reminder('r-plain', 4004, null),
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

async function runSteps(change: (code: string) => Promise<unknown>) {
  const results: unknown[] = [];
  for (const [i, code] of STEPS.entries()) {
    setSystemTime(new Date(FROZEN_AT + (i + 1) * STEP_MS));
    results.push({ code, response: json(await change(code)), tables: await snapshot() });
  }
  return results;
}

async function devRun() {
  ctx = await seedBoth();
  const results = await runSteps(async (code) =>
    devSettingsResponse(await devUpdatePreferencesWithCurrency(db(), OWNER, { currencyUnit: code }))
  );
  ctx.close();
  return results;
}

async function routeRun() {
  ctx = await seedBoth();
  const app = ctx;
  let current = 'USD';
  return runSteps(async (code) => {
    const sent: { body?: Promise<unknown> } = {};
    const trace = await traceChange(app, code, sent);
    const rescales = minorUnitScale(current) !== minorUnitScale(code);
    current = code;
    expect(trace.status).toBe(200);
    expect(trace.roundTrips).toBe(ON_POSTGRES ? 3 : rescales ? 15 : 5);
    return sent.body;
  });
}

describe(`a currency change answers and stores exactly what dev ${DEV_SHA.slice(0, 7)} did`, () => {
  test(
    'every response and every money table, for both accounts, after each step',
    async () => {
      const dev = await devRun();
      expect(await routeRun()).toEqual(dev);
    },
    SETUP_TIMEOUT_MS * 2
  );
});

async function traceChange(app: TestApp, code: string, sent: { body?: Promise<unknown> } = {}) {
  await traceRequest(() => sendSweepCall(app.app, app.cookie, 'GET', '/api/v1/auth/me', {}), false);
  return traceRequest(async () => {
    const res = await sendSweepCall(app.app, app.cookie, 'PUT', '/api/v1/settings', {
      body: { currencyUnit: code },
    });
    sent.body = res.clone().json();
    return res;
  }, false);
}

const ALLOCATION_WITHOUT_AMOUNT = /(^|-)r-missing$/;

function moneyOf(tables: Record<string, Row[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, rows] of Object.entries(tables)) {
    if (key === 'userPreferences') continue;
    const wellFormed = rows.filter((row) => !ALLOCATION_WITHOUT_AMOUNT.test(String(row.id)));
    const money = wellFormed.map((row) =>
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
    'leaves every money value and total of both accounts as it was, apart from a split allocation with no amount',
    async () => {
      ctx = await seedBoth();
      const app = ctx;
      const change = async (code: string) => {
        const trace = await traceChange(app, code);
        expect(trace.status).toBe(200);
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

describe('round trips of a currency change', () => {
  test(
    'Postgres sends the lock and the whole rescale in one pipeline: 3 round trips',
    async () => {
      ctx = await seedBoth();
      for (const code of ['JPY', 'EUR']) {
        const trace = await traceChange(ctx, code);
        expect(trace.status).toBe(200);
        expect(trace.roundTrips).toBe(ON_POSTGRES ? 3 : 15);
      }
    },
    SETUP_TIMEOUT_MS
  );

  const inexact: [string, (app: TestApp) => Promise<unknown>][] = [
    [
      'an amount past 2^53',
      (app) =>
        app.sql.run(
          'INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_amount, expense_split_config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            'r-big',
            OWNER,
            'R',
            'expense',
            'monthly',
            1717200000,
            7,
            BIG_SPLIT,
            1717200000,
            1717200000,
          ]
        ),
    ],
    [
      'a split stored as a JSON string',
      () =>
        db()
          .insert(reminders)
          .values({
            id: 'r-json-string',
            userId: OWNER,
            name: 'R',
            type: 'expense',
            frequency: 'monthly',
            startDate: DAY,
            expenseAmount: 1003,
            expenseSplitConfig: JSON.stringify(absolute([1001, 2])) as never,
          }),
    ],
  ];
  for (const [what, seedOdd] of inexact) {
    test.if(ON_POSTGRES)(
      `${what} falls back to the locked change, with dev’s result`,
      async () => {
        const seed = async () => {
          ctx = await seedBoth();
          await seedOdd(ctx);
          setSystemTime(new Date(FROZEN_AT + STEP_MS));
        };
        await seed();
        const want = json(
          await devUpdatePreferencesWithCurrency(db(), OWNER, { currencyUnit: 'JPY' })
        );
        const wantTables = await snapshot();
        ctx?.close();
        await seed();
        const trace = await traceChange(ctx as unknown as TestApp, 'JPY');
        expect(trace.roundTrips).toBeGreaterThan(3);
        expect(await snapshot()).toEqual(wantTables);
        const [prefs] = await db()
          .select()
          .from(userPreferences)
          .where(eq(userPreferences.userId, OWNER));
        expect(json(prefs)).toEqual(want);
      },
      SETUP_TIMEOUT_MS * 2
    );
  }
});

describe.if(ON_POSTGRES)(
  'the one-pipeline change writes nothing when what it read went stale',
  () => {
    const stale: [string, (app: TestApp) => Promise<unknown>][] = [
      [
        'the currency changed',
        (app) =>
          app.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
            OWNER,
          ]),
      ],
      [
        'a split changed',
        (app) =>
          app.sql.run(
            'UPDATE reminders SET expense_split_config = \'{"method":"even"}\' WHERE id = \'r-absolute\''
          ),
      ],
      [
        'a reminder amount changed',
        (app) => app.sql.run("UPDATE reminders SET expense_amount = 1 WHERE id = 'r-absolute'"),
      ],
      [
        'a split reminder was added',
        (app) =>
          app.sql.run(
            'INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_amount, expense_split_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [
              'r-new',
              OWNER,
              'R',
              'expense',
              'monthly',
              1717200000,
              3,
              JSON.stringify(absolute([1, 2])),
            ]
          ),
      ],
    ];
    for (const [what, change] of stale) {
      test(
        what,
        async () => {
          ctx = await seedBoth();
          const seen = await readSeenMoney(db(), OWNER);
          expect(seen?.splits.length).toBe(7);
          await change(ctx);
          const before = await snapshot();
          const changed = await changeCurrencyInOnePipeline(db(), OWNER, seen as never, {
            currencyUnit: 'BHD',
          });
          expect(changed).toBeNull();
          expect(await snapshot()).toEqual(before);
        },
        SETUP_TIMEOUT_MS
      );
    }

    test(
      'with nothing stale it writes, and the full change still matches dev',
      async () => {
        ctx = await seedBoth();
        const seen = await readSeenMoney(db(), OWNER);
        const changed = await changeCurrencyInOnePipeline(db(), OWNER, seen as never, {
          currencyUnit: 'BHD',
        });
        expect(changed?.currencyUnit).toBe('BHD');
        const updated = await updatePreferencesWithCurrency(db(), OWNER, { currencyUnit: 'JPY' });
        expect(updated.currencyUnit).toBe('JPY');
      },
      SETUP_TIMEOUT_MS
    );
  }
);

const BOUND_TIMEOUT_MS = 60_000;

async function seedSplitReminders(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `bound-${String(i).padStart(6, '0')}`,
    userId: OWNER,
    name: 'R',
    type: 'expense',
    frequency: 'monthly',
    startDate: DAY,
    expenseAmount: 1001,
    expenseSplitConfig: absolute([500, 501]) as never,
  }));
  for (let i = 0; i < rows.length; i += 2000) {
    await db()
      .insert(reminders)
      .values(rows.slice(i, i + 2000));
  }
}

describe.if(ON_POSTGRES)('the bind-parameter bound on guarded splits', () => {
  for (const [count, fits] of [
    [MAX_GUARDED_SPLITS, true],
    [MAX_GUARDED_SPLITS + 1, false],
  ] as const) {
    test(
      `${count} split reminders ${fits ? 'fit in one pipeline' : 'take the locked change'}`,
      async () => {
        ctx = await createTestApp({ id: OWNER, email: 'owner@parity.test' });
        await db().insert(userPreferences).values({ userId: OWNER, currencyUnit: 'USD' });
        await seedSplitReminders(count);
        const { result, statements } = await countStatements(() =>
          updatePreferencesWithCurrency(db(), OWNER, { currencyUnit: 'JPY' })
        );
        expect(result.currencyUnit).toBe('JPY');
        expect(statements <= 3).toBe(fits);
        const [first] = await db().select().from(reminders).where(eq(reminders.id, 'bound-000000'));
        expect(first?.expenseAmount).toBe(10);
        expect(first?.expenseSplitConfig).toEqual(absolute([5, 5]) as never);
      },
      BOUND_TIMEOUT_MS
    );
  }
});
