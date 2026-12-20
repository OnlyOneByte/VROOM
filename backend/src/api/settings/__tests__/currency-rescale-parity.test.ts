import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getTableColumns, type Table } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../../sync/money-rescale';

const TABLES: Record<string, Table> = {
  vehicles,
  expenses,
  financing: vehicleFinancing,
  insuranceTerms,
  insuranceClaims,
  insuranceTermVehicles,
  insuranceCoverages,
  insuranceTermDiscounts,
  reminders,
};

const OTHER = 'other-user';
const DAY = 1700000000;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
}

type Row = Record<string, unknown>;

const run = (sql: string, params: (string | number | null)[]) => ctx.sql.run(sql, params);

type Int = ReturnType<typeof random>;

async function seedCars(int: Int): Promise<string[]> {
  await run("INSERT INTO users (id, email, display_name) VALUES (?, 'o@x.test', 'O')", [OTHER]);
  const cars = [
    await seedVehicle(ctx, { make: 'A', model: 'One', year: 2020 }),
    await seedVehicle(ctx, { make: 'B', model: 'Two', year: 2021 }),
    await seedVehicle(ctx, { make: 'C', model: 'Three', year: 2022 }),
  ];
  await run(
    "INSERT INTO vehicles (id, user_id, make, model, year, purchase_price) VALUES ('other-car', ?, 'M', 'X', 2020, 2500050)",
    [OTHER]
  );
  for (const car of cars) {
    await run('UPDATE vehicles SET purchase_price = ?, sale_price = ? WHERE id = ?', [
      int(0, 9_999_999),
      int(0, 3) === 0 ? null : int(0, 999_999),
      car,
    ]);
  }
  return cars;
}

async function seedExpenses(int: Int, cars: string[]): Promise<void> {
  const user = ctx.user.id;
  const expense = (
    id: string,
    owner: string,
    car: string,
    amount: number,
    group: string | null,
    total: number | null
  ) =>
    run(
      'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, group_id, group_total, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, car, owner, 'fuel', DAY, amount, group, total, int(0, 1) ? DAY + int(0, 9) : 4102444800]
    );
  for (let i = 0; i < 30; i++) {
    await expense(`e-${i}`, user, cars[i % 3] as string, int(-60_000, 600_000), null, null);
  }
  for (let g = 0; g < 8; g++) {
    const legs = Array.from({ length: int(2, 4) }, () => int(-5_000, 90_000));
    const sum = legs.reduce((a, b) => a + b, 0);
    const drift = [0, 0, 0, int(-9, 9), int(-3_000, 3_000)][g % 5] ?? 0;
    const total = g === 7 ? null : sum + drift;
    for (const [i, leg] of legs.entries()) {
      await expense(
        `g${g}-${int(0, 9)}${i}`,
        user,
        cars[i % 3] as string,
        leg,
        `group-${g}`,
        total
      );
    }
  }
  for (const leg of ['tie-x', 'tie-b', 'tie-m']) {
    await expense(`${leg}${int(0, 9)}`, user, cars[0] as string, 3333, 'group-tie', 9999);
  }
  for (const [i, leg] of [-3367, 6689, 6678].entries()) {
    await expense(`neg-${int(0, 9)}${i}`, user, cars[1] as string, leg, 'group-neg', 10000);
  }
  await expense('other-expense', OTHER, 'other-car', 12345, 'group-0', 99999);
}

async function seedInsurance(int: Int, cars: string[]): Promise<void> {
  await run(
    'INSERT INTO vehicle_financing (id, vehicle_id, provider, original_amount, term_months, start_date, payment_amount, residual_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['fin', cars[0] as string, 'Bank', int(0, 9_999_999), 36, DAY, int(0, 99_999), int(-500, 500)]
  );
  await run(
    'INSERT INTO vehicle_financing (id, vehicle_id, provider, original_amount, term_months, start_date, payment_amount, residual_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['other-fin', 'other-car', 'Bank', 1000050, 36, DAY, 37286, 149]
  );
  for (const [policy, owner] of [
    ['policy', ctx.user.id],
    ['other-policy', OTHER],
  ] as const) {
    await run('INSERT INTO insurance_policies (id, user_id, company) VALUES (?, ?, ?)', [
      policy,
      owner,
      'Co',
    ]);
  }
  for (const [term, policy] of [
    ['term-1', 'policy'],
    ['term-2', 'policy'],
    ['other-term', 'other-policy'],
  ] as const) {
    await run(
      'INSERT INTO insurance_terms (id, policy_id, start_date, end_date, total_cost, monthly_cost, premium_total, fees_total, refund_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        term,
        policy,
        DAY,
        DAY + 3e7,
        int(0, 999_999),
        int(0, 99_999),
        int(0, 999_999),
        int(0, 9_999),
        int(0, 999),
      ]
    );
    const carsOnTerm = term === 'other-term' ? ['other-car'] : cars;
    for (const [position, car] of carsOnTerm.entries()) {
      await run(
        'INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position, premium_amount) VALUES (?, ?, ?, ?)',
        [term, car, position, term === 'term-1' ? 50050 : position === 1 ? null : int(0, 99_999)]
      );
    }
    await run(
      'INSERT INTO insurance_coverages (id, term_id, vehicle_id, code, limit_per_person, limit_per_accident, limit_amount, limit_per_day, deductible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        `${term}-cov`,
        term,
        carsOnTerm[0] as string,
        'rental',
        int(0, 9e7),
        int(0, 9e7),
        null,
        int(0, 9_999),
        int(0, 99_999),
      ]
    );
    await run(
      'INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES (?, ?, ?, ?)',
      [`${term}-disc`, term, 'Multi-car', int(0, 9_999)]
    );
  }
  await run(
    'INSERT INTO insurance_claims (id, policy_id, claim_date, claim_type, payout_amount) VALUES (?, ?, ?, ?, ?)',
    ['claim', 'policy', DAY, 'collision', int(-999, 999_999)]
  );
  await run(
    'INSERT INTO insurance_claims (id, policy_id, claim_date, claim_type, payout_amount) VALUES (?, ?, ?, ?, ?)',
    ['other-claim', 'other-policy', DAY, 'collision', 123457]
  );
}

async function seedReminders(int: Int, cars: string[]): Promise<void> {
  const user = ctx.user.id;
  const absolute = (amounts: number[]) =>
    JSON.stringify({
      method: 'absolute',
      allocations: amounts.map((amount, i) => ({ vehicleId: cars[i % 3], amount })),
    });
  const reminder = (id: string, owner: string, amount: number | null, split: string | null) =>
    run(
      'INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_amount, expense_split_config) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, owner, 'R', 'expense', 'monthly', DAY, amount, split]
    );
  const parts = [int(0, 9_999), int(0, 9_999), int(0, 9_999)];
  await reminder(
    'r-absolute',
    user,
    parts.reduce((a, b) => a + b, 0),
    absolute(parts)
  );
  await reminder('r-no-amount', user, null, absolute([int(0, 999), int(0, 999)]));
  await reminder(
    'r-even',
    user,
    int(0, 99_999),
    JSON.stringify({ method: 'even', vehicleIds: cars })
  );
  await reminder('r-plain', user, int(0, 99_999), null);
  await reminder('other-reminder', OTHER, 10001, absolute([5001, 5000]));
}

async function seedAccount(seed: number): Promise<void> {
  const int = random(seed);
  const cars = await seedCars(int);
  await seedExpenses(int, cars);
  await seedInsurance(int, cars);
  await seedReminders(int, cars);
}

const keyOf = (key: string, row: Row) =>
  key === 'insuranceTermVehicles' ? `${row.termId}/${row.vehicleId}` : String(row.id);

const isOther = (key: string, row: Row) => keyOf(key, row).includes('other');

async function snapshot(): Promise<Record<string, Row[]>> {
  const db = appContext().asyncDb;
  const out: Record<string, Row[]> = {};
  for (const [key, table] of Object.entries(TABLES)) {
    const rows = (await db.select().from(table as never)) as Row[];
    out[key] = rows.sort((a, b) => keyOf(key, a).localeCompare(keyOf(key, b)));
  }
  return out;
}

function money(key: string, rows: Row[]): Row[] {
  const names = Object.keys(getTableColumns(TABLES[key] as Table)).filter(
    (name) => MONEY_CENTS_FIELDS.has(name) || name === 'expenseSplitConfig'
  );
  return rows.map((row) => ({
    key: keyOf(key, row),
    ...Object.fromEntries(names.map((name) => [name, row[name] ?? null])),
  }));
}

function expected(before: Record<string, Row[]>, from: number, to: number) {
  const owned = Object.fromEntries(
    Object.entries(before).map(([key, rows]) => [key, rows.filter((row) => !isOther(key, row))])
  );
  const rescaled = rescaleMoneyTables(owned, from, to, TABLES);
  return Object.fromEntries(
    Object.entries(before).map(([key, rows]) => {
      const mine = new Map((rescaled[key] ?? []).map((row) => [keyOf(key, row), row]));
      return [
        key,
        money(
          key,
          rows.map((row) => mine.get(keyOf(key, row)) ?? row)
        ),
      ];
    })
  );
}

async function setCurrency(code: string): Promise<void> {
  const res = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: code });
  expect(res.status).toBe(200);
}

const STEPS: [string, number, number][] = [
  ['JPY', 100, 1],
  ['BHD', 1, 1000],
  ['USD', 1000, 100],
  ['KWD', 100, 1000],
  ['JPY', 1000, 1],
];

function expectBumpedStamps(before: Row[], after: Row[], startedAt: number): void {
  const stamps = new Map(before.map((row) => [row.id, row.updatedAt as Date]));
  for (const row of after) {
    const previous = stamps.get(row.id) as Date;
    const stamp = row.updatedAt as Date;
    if (isOther('expenses', row)) {
      expect(stamp).toEqual(previous);
      continue;
    }
    const floor = Math.max(startedAt, previous.getTime() / 1000 + 1);
    expect(stamp.getTime() / 1000).toBeGreaterThanOrEqual(floor);
    expect(stamp.getTime() / 1000).toBeLessThanOrEqual(Math.max(floor, Date.now() / 1000));
  }
}

async function expectStep(code: string, from: number, to: number): Promise<void> {
  const before = await snapshot();
  const startedAt = Math.floor(Date.now() / 1000);
  await setCurrency(code);
  const after = await snapshot();
  const want = expected(before, from, to);
  for (const key of Object.keys(TABLES)) {
    expect(money(key, after[key] ?? []), `${code} ${key}`).toEqual(want[key] ?? []);
  }
  expectBumpedStamps(before.expenses ?? [], after.expenses ?? [], startedAt);
}

describe('the set-based currency rescale matches the row-by-row rescale', () => {
  for (const seed of [1, 2, 3]) {
    test(`seed ${seed}: every step of USD, JPY, BHD, USD, KWD, JPY`, async () => {
      await seedAccount(seed);
      for (const [code, from, to] of STEPS) await expectStep(code, from, to);
    });
  }
});
