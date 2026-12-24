import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import {
  expenses,
  insurancePolicies,
  reminders,
  userPreferences,
  users,
  vehicles,
} from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { activityChecksSettled } from '../../../middleware/activity';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { restoreService } from '../restore';
import {
  BACKUP_CAR,
  BACKUP_EXPENSE,
  backupOf,
  CURRENCY_CHANGED,
  expectConflict,
  fulfilledValue,
  moneyState,
  pauseFirstCallBefore,
  reachedWithin,
  rejectionOf,
  SEED_CAR,
  setCurrency,
} from './money-lock-fixtures';

const HELD_MONEY_CHECK = /^select case when exists/i;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const db = () => appContext().asyncDb;
const OTHER_USER = 'no-row-other-user';
const OTHER_CAR = 'no-row-other-car';

async function ownCar(price: number | null = 5000): Promise<void> {
  await db().insert(vehicles).values({
    id: SEED_CAR,
    userId: ctx.user.id,
    make: 'Own',
    model: 'Car',
    year: 2020,
    purchasePrice: price,
  });
}

const ROOTS: [string, () => Promise<void>][] = [
  ['a car', () => ownCar(null)],
  [
    'an insurance policy',
    async () => {
      await db()
        .insert(insurancePolicies)
        .values({ id: 'no-row-policy', userId: ctx.user.id, company: 'Own Mutual' });
    },
  ],
  [
    'an expense on a car shared with the account',
    async () => {
      await db()
        .insert(users)
        .values({ id: OTHER_USER, email: 'other@example.com', displayName: 'Other' });
      await db()
        .insert(vehicles)
        .values({ id: OTHER_CAR, userId: OTHER_USER, make: 'Other', model: 'Car', year: 2019 });
      await db()
        .insert(expenses)
        .values({
          id: 'no-row-expense',
          vehicleId: OTHER_CAR,
          userId: ctx.user.id,
          category: 'misc',
          date: new Date(Date.UTC(2024, 2, 1)),
          expenseAmount: 700,
        });
    },
  ],
  [
    'a reminder',
    async () => {
      await db()
        .insert(reminders)
        .values({
          id: 'no-row-reminder',
          userId: ctx.user.id,
          name: 'Oil',
          type: 'maintenance',
          frequency: 'monthly',
          startDate: new Date(Date.UTC(2024, 0, 1)),
        });
    },
  ],
];

async function heldMoneyChecks<T>(
  run: () => Promise<T>
): Promise<{ checks: number; outcome: PromiseSettledResult<T> }> {
  let outcome: PromiseSettledResult<T> | undefined;
  const { live } = await traceStatements(async () => {
    [outcome] = await Promise.allSettled([run()]);
  });
  return {
    checks: live.sent.filter((text) => HELD_MONEY_CHECK.test(text)).length,
    outcome: outcome as PromiseSettledResult<T>,
  };
}

async function accountRows(userId: string) {
  return {
    preferences: await db()
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId)),
    vehicles: await db().select().from(vehicles).where(eq(vehicles.userId, userId)),
    expenses: await db().select().from(expenses).where(eq(expenses.userId, userId)),
    policies: await db()
      .select()
      .from(insurancePolicies)
      .where(eq(insurancePolicies.userId, userId)),
    reminders: await db().select().from(reminders).where(eq(reminders.userId, userId)),
  };
}

const merge = (zip: Buffer) => () => restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');

describe('a merge into an account with no settings row', () => {
  test('refuses when a default settings row is committed after the backup was read, and stores nothing', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    const parsed = pauseFirstCallBefore(restoreService, 'applyRestore');
    let outcome: PromiseSettledResult<unknown> | undefined;
    try {
      const merging = Promise.allSettled([merge(zip)()]);
      expect(await reachedWithin(parsed.reached)).toBe(true);
      const read = await ctx.authed('GET', '/api/v1/settings');
      expect(read.status).toBe(200);
      await activityChecksSettled();
      expect((await moneyState(ctx.user.id)).currency).toEqual(['USD']);
      parsed.resume();
      [outcome] = await merging;
    } finally {
      parsed.restore();
    }
    expectConflict(rejectionOf(outcome as PromiseSettledResult<unknown>), CURRENCY_CHANGED);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['USD'],
      carPrice: {},
      expenses: {},
      loan: null,
    });
  });

  test('refuses over a car the account already holds at the default scale, which keeps its amount', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await ownCar(5000);
    const [outcome] = await Promise.allSettled([merge(zip)()]);
    expectConflict(rejectionOf(outcome), CURRENCY_CHANGED);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: [],
      carPrice: { [SEED_CAR]: 5000 },
      expenses: {},
      loan: null,
    });
  });

  for (const [root, seed] of ROOTS) {
    test(`refuses when the account owns ${root}, and every row it holds keeps its amount`, async () => {
      const zip = await backupOf(ctx.user.id, 'KWD', 12000);
      await seed();
      const before = await accountRows(ctx.user.id);
      const { checks, outcome } = await heldMoneyChecks(merge(zip));
      expectConflict(rejectionOf(outcome), CURRENCY_CHANGED);
      expect(checks).toBe(1);
      expect(await accountRows(ctx.user.id)).toEqual(before);
    });
  }

  test('keeps the 700-unit expense on a shared car unchanged when it refuses', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await (ROOTS[2] as [string, () => Promise<void>])[1]();
    const [outcome] = await Promise.allSettled([merge(zip)()]);
    expectConflict(rejectionOf(outcome), CURRENCY_CHANGED);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: [],
      carPrice: {},
      expenses: { 'no-row-expense': 700 },
      loan: null,
    });
  });

  test('into an empty account commits the backup with its own currency', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    const { checks, outcome } = await heldMoneyChecks(merge(zip));
    expect(fulfilledValue(outcome).success).toBe(true);
    expect(checks).toBe(1);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['KWD'],
      carPrice: { [BACKUP_CAR]: null },
      expenses: { [BACKUP_EXPENSE]: 12000 },
      loan: null,
    });
  });
});

describe('the no-row merge check stays off every other restore', () => {
  test('an account with a settings row merges a backup in another scale, as documented', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await setCurrency(ctx.user.id, 'USD');
    await ownCar(5000);
    const { checks, outcome } = await heldMoneyChecks(merge(zip));
    expect(fulfilledValue(outcome).success).toBe(true);
    expect(checks).toBe(0);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['USD'],
      carPrice: { [SEED_CAR]: 5000, [BACKUP_CAR]: null },
      expenses: { [BACKUP_EXPENSE]: 12000 },
      loan: null,
    });
  });

  test('a replace into an account with no settings row', async () => {
    const zip = await backupOf(ctx.user.id, 'KWD', 12000);
    await ownCar(5000);
    const { checks, outcome } = await heldMoneyChecks(() =>
      restoreService.restoreFromBackup(ctx.user.id, zip, 'replace')
    );
    expect(fulfilledValue(outcome).success).toBe(true);
    expect(checks).toBe(0);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['KWD'],
      carPrice: { [BACKUP_CAR]: null },
      expenses: { [BACKUP_EXPENSE]: 12000 },
      loan: null,
    });
  });

  test('a backup without settings', async () => {
    const zip = await backupOf(ctx.user.id, null, 1234);
    await ownCar(5000);
    const { checks, outcome } = await heldMoneyChecks(merge(zip));
    expect(fulfilledValue(outcome).success).toBe(true);
    expect(checks).toBe(0);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: [],
      carPrice: { [SEED_CAR]: 5000, [BACKUP_CAR]: null },
      expenses: { [BACKUP_EXPENSE]: 1234 },
      loan: null,
    });
  });

  test('a backup at the default scale', async () => {
    const zip = await backupOf(ctx.user.id, 'EUR', 1234);
    await ownCar(5000);
    const { checks, outcome } = await heldMoneyChecks(merge(zip));
    expect(fulfilledValue(outcome).success).toBe(true);
    expect(checks).toBe(0);
    expect(await moneyState(ctx.user.id)).toEqual({
      currency: ['EUR'],
      carPrice: { [SEED_CAR]: 5000, [BACKUP_CAR]: null },
      expenses: { [BACKUP_EXPENSE]: 1234 },
      loan: null,
    });
  });
});
