import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { expenses } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const setCurrency = (currency: string) =>
  ctx.sql.run(
    'INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET currency_unit = excluded.currency_unit',
    [ctx.user.id, currency]
  );

async function save(clientId: string) {
  const res = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'maintenance',
    expenseAmount: 1234,
    date: '2026-01-15T10:00:00.000Z',
    clientId,
  });
  const body = await json<DataEnvelope<{ id: string; expenseAmount: number }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data;
}

const stored = async (id: string) =>
  (
    await appContext()
      .asyncDb.select({ amount: expenses.expenseAmount })
      .from(expenses)
      .where(eq(expenses.id, id))
  )[0]?.amount;

describe('saving an expense while the currency changes', () => {
  test('without a change the one-statement save stores it at the seen scale', async () => {
    const direct = spyOn(repos().expenses, 'createIfCurrency');
    const saved = await save('steady');
    expect(await direct.mock.results[0]?.value).not.toBeNull();
    direct.mockRestore();
    expect(saved.expenseAmount).toBe(1234);
    expect(await stored(saved.id)).toBe(123400);
  });

  test('a currency change after the check makes the save fall back and use the new scale', async () => {
    const original = repos().expenses.createIfCurrency.bind(repos().expenses);
    const direct = spyOn(repos().expenses, 'createIfCurrency').mockImplementation(
      async (...args) => {
        await setCurrency('JPY');
        return original(...args);
      }
    );
    const fallback = spyOn(repos().preferences, 'writeAtCurrentScale');
    const saved = await save('racing');
    expect(await direct.mock.results[0]?.value).toBeNull();
    expect(fallback).toHaveBeenCalledTimes(1);
    direct.mockRestore();
    fallback.mockRestore();
    expect(saved.expenseAmount).toBe(1234);
    expect(await stored(saved.id)).toBe(1234);
    const rows = await appContext().asyncDb.select({ id: expenses.id }).from(expenses);
    expect(rows).toEqual([{ id: saved.id }]);
  });
});
