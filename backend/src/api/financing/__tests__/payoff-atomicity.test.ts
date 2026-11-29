import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
let restoreUpdates: (() => Promise<void>) | null = null;

afterEach(async () => {
  await restoreUpdates?.();
  restoreUpdates = null;
  ctx.close();
});

async function blockExpenseUpdates(): Promise<void> {
  restoreUpdates = await failWrites(ctx.sql, {
    name: 'test_block_expense_update',
    table: 'expenses',
    event: 'UPDATE',
    message: 'expense update blocked by test',
  });
}

async function seedLoanWithPayment(): Promise<{ financingId: string; expenseId: string }> {
  const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2022 });
  const loanRes = await ctx.authed('POST', `/api/v1/financing/vehicles/${vehicleId}/financing`, {
    financingType: 'loan',
    provider: 'Test Credit Union',
    originalAmount: 20000,
    apr: 5,
    termMonths: 60,
    startDate: '2024-01-01',
    paymentAmount: 380,
    paymentFrequency: 'monthly',
  });
  const loan = await json<DataEnvelope<{ id: string }>>(loanRes);
  expect(loanRes.status, JSON.stringify(loan)).toBeLessThan(300);
  const expenseRes = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'financial',
    expenseAmount: 380,
    date: '2024-02-01T00:00:00.000Z',
    sourceType: 'financing',
    sourceId: loan.data.id,
  });
  const expense = await json<DataEnvelope<{ id: string }>>(expenseRes);
  expect(expenseRes.status, JSON.stringify(expense)).toBeLessThan(300);
  return { financingId: loan.data.id, expenseId: expense.data.id };
}

async function financingRow(id: string): Promise<{ is_active: number; end_date: number | null }> {
  return (await ctx.sql.get('SELECT is_active, end_date FROM vehicle_financing WHERE id = ?', [
    id,
  ])) as { is_active: number; end_date: number | null };
}

async function expenseSource(id: string): Promise<string | null> {
  const r = (await ctx.sql.get('SELECT source_id FROM expenses WHERE id = ?', [id])) as {
    source_id: string | null;
  };
  return r.source_id;
}

describe('financing payoff is atomic with detaching its payments', () => {
  for (const [method, suffix] of [
    ['PUT', '/payoff'],
    ['DELETE', ''],
  ] as const) {
    test(`${method} fails and keeps the loan active when the payments cannot be detached`, async () => {
      const { financingId, expenseId } = await seedLoanWithPayment();
      await blockExpenseUpdates();

      const res = await ctx.authed(method, `/api/v1/financing/${financingId}${suffix}`, {});

      expect(res.status).toBeGreaterThanOrEqual(500);
      expect((await financingRow(financingId)).is_active).toBe(1);
      expect((await financingRow(financingId)).end_date).toBeNull();
      expect(await expenseSource(expenseId)).toBe(financingId);
    });
  }

  test('a successful payoff deactivates the loan and detaches its payments together', async () => {
    const { financingId, expenseId } = await seedLoanWithPayment();

    const res = await ctx.authed('PUT', `/api/v1/financing/${financingId}/payoff`, {});

    expect(res.status).toBe(200);
    expect((await financingRow(financingId)).is_active).toBe(0);
    expect(await expenseSource(expenseId)).toBeNull();
  });
});
