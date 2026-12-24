import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { transactionPathSwitch } from './transaction-path';

const transactionPath = transactionPathSwitch();
let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface PolicyBody {
  id: string;
  terms: Array<{ id: string }>;
}

async function premiumRows(termId: string): Promise<Array<{ id: string; expense_amount: number }>> {
  return (await ctx.sql.all(
    `SELECT id, expense_amount FROM expenses
        WHERE source_type = 'insurance_term' AND source_id = ?`,
    [termId]
  )) as Array<{ id: string; expense_amount: number }>;
}

async function seedCostedTerm(): Promise<{ policyId: string; termId: string }> {
  const vehicleId = await seedVehicle(ctx, { nickname: 'Insured' });
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        totalCost: 1200,
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  const termId = body.data.terms[0]?.id;
  expect(termId, 'the seeded policy must have a term').toBeTruthy();
  expect(
    (await premiumRows(termId as string)).length,
    'the costed term must materialize a premium'
  ).toBe(1);
  return { policyId: body.data.id, termId: termId as string };
}

async function attachReceipt(termId: string): Promise<void> {
  const premium = (await premiumRows(termId))[0]?.id ?? '';
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('premium-receipt', ?, 'expense', ?, 'r.jpg', 'image/jpeg', 1)`,
    [ctx.user.id, premium]
  );
}

const receiptCount = async () =>
  (
    (await ctx.sql.get("SELECT COUNT(*) AS n FROM photos WHERE id = 'premium-receipt'")) as {
      n: number;
    }
  ).n;

describe('insurance term update premium recreate failure', () => {
  test('reports the failure instead of answering 200', async () => {
    transactionPath.use();
    const { policyId, termId } = await seedCostedTerm();
    await attachReceipt(termId);
    const spy = spyOn(repos().expenses, 'createSplitExpense').mockImplementation(() => {
      throw new Error('forced recreate failure');
    });

    try {
      const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
        totalCost: 1500,
      });
      const body = await json<{ success: boolean; error?: { message: string } }>(res);

      const rows = await premiumRows(termId);
      expect(rows.length, 'the old premium row is kept when the recreate fails').toBe(1);
      expect(rows[0]?.expense_amount).toBe(120_000);
      expect(res.status, JSON.stringify(body)).toBe(500);
      expect(body.success).toBe(false);
      expect(body.error?.message).toContain('could not be updated, so nothing was saved');
      expect(await receiptCount(), 'the kept premium keeps its photo').toBe(1);
      const term = (await ctx.sql.get('SELECT total_cost AS t FROM insurance_terms WHERE id = ?', [
        termId,
      ])) as { t: number };
      expect(term.t, 'the term change rolls back with its premium').toBe(120_000);
    } finally {
      spy.mockRestore();
    }
  });

  test('a successful update still answers 200 and re-materializes the premium', async () => {
    const { policyId, termId } = await seedCostedTerm();

    const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      totalCost: 1500,
    });
    expect(res.status).toBe(200);
    const rows = await premiumRows(termId);
    expect(rows.length).toBe(1);
    expect(rows[0]?.expense_amount).toBe(150_000);
  });

  test('a currency change during the update keeps the old premium and its photo', async () => {
    transactionPath.use();
    const { policyId, termId } = await seedCostedTerm();
    await attachReceipt(termId);
    const preferences = repos().preferences;
    const read = preferences.lockedMoneyScale.bind(preferences);
    let calls = 0;
    const spy = spyOn(preferences, 'lockedMoneyScale').mockImplementation(
      async (userId: string) => {
        calls++;
        return calls === 1 ? 1 : read(userId);
      }
    );
    try {
      const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
        totalCost: 1500,
      });
      expect(res.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    const saved = (await ctx.sql.get('SELECT total_cost AS t FROM insurance_terms WHERE id = ?', [
      termId,
    ])) as { t: number };
    expect(saved.t, 'the term and its premium are saved together or not at all').toBe(120_000);
    expect((await premiumRows(termId)).map((r) => r.expense_amount)).toEqual([120_000]);
    expect(await receiptCount()).toBe(1);
  });
});
