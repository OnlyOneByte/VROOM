import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { make: 'Yen', model: 'Car', year: 2021 });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const expenseBody = () => ({
  vehicleId,
  category: 'maintenance',
  date: '2024-04-02',
  expenseAmount: 30,
});

async function storedAmounts(): Promise<number[]> {
  return (
    (await ctx.sql.all('SELECT expense_amount AS a FROM expenses ORDER BY created_at')) as {
      a: number;
    }[]
  ).map((row) => row.a);
}

const RACE_TIMEOUT_MS = 10_000;

describe('a currency change landing between a write reading the scale and saving', () => {
  test(
    'the expense is stored at the scale of the currency it was written in',
    async () => {
      const preferences = repos().preferences;
      const read = preferences.lockedMoneyScale.bind(preferences);
      const sent: { change?: Promise<Response> } = {};
      const spy = spyOn(preferences, 'lockedMoneyScale').mockImplementation(
        async (userId: string) => {
          const scale = await read(userId);
          sent.change ??= ctx.outsideTransaction(() =>
            ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
          return scale;
        }
      );
      try {
        const raced = await ctx.authed('POST', '/api/v1/expenses', {
          ...expenseBody(),
          mileage: 1000,
        });
        expect(raced.status).toBe(201);
        expect((await sent.change)?.status).toBe(200);
      } finally {
        spy.mockRestore();
      }
      expect(await storedAmounts()).toEqual([30]);
    },
    RACE_TIMEOUT_MS
  );

  test(
    'a change after the permission check makes the one-statement save fall back',
    async () => {
      const expenses = repos().expenses;
      const insert = expenses.createIfCurrency.bind(expenses);
      const sent: { change?: Response; direct?: unknown } = {};
      const direct = spyOn(expenses, 'createIfCurrency').mockImplementation(async (...args) => {
        sent.change = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
        sent.direct = await insert(...args);
        return sent.direct as Awaited<ReturnType<typeof insert>>;
      });
      const fallback = spyOn(repos().preferences, 'writeAtCurrentScale');
      try {
        const raced = await ctx.authed('POST', '/api/v1/expenses', expenseBody());
        expect(raced.status).toBe(201);
        expect(sent.change?.status).toBe(200);
        expect(sent.direct).toBeNull();
        expect(fallback).toHaveBeenCalledTimes(1);
      } finally {
        direct.mockRestore();
        fallback.mockRestore();
      }
      expect(await storedAmounts()).toEqual([30]);
    },
    RACE_TIMEOUT_MS
  );

  test('without a currency change in between, the write saves at the current scale', async () => {
    const res = await ctx.authed('POST', '/api/v1/expenses', expenseBody());
    expect(res.status).toBe(201);
    expect(await storedAmounts()).toEqual([3000]);
  });

  test(
    'a reminder trigger copies the amount the currency change left on the reminder',
    async () => {
      const created = await ctx.authed('POST', '/api/v1/reminders', {
        name: 'Monthly premium',
        type: 'expense',
        frequency: 'monthly',
        startDate: '2024-01-15T00:00:00.000Z',
        vehicleIds: [vehicleId],
        expenseCategory: 'financial',
        expenseAmount: 100,
      });
      expect(created.status).toBe(201);
      const reminders = repos().reminders;
      const findTriggerable = reminders.findTriggerable.bind(reminders);
      const spy = spyOn(reminders, 'findTriggerable').mockImplementation(async (userId, now) => {
        const stale = await findTriggerable(userId, now);
        const res = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
        expect(res.status).toBe(200);
        return stale;
      });
      try {
        expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
      } finally {
        spy.mockRestore();
      }
      const amounts = new Set(await storedAmounts());
      expect(amounts).toEqual(new Set([100]));
    },
    RACE_TIMEOUT_MS
  );
});
