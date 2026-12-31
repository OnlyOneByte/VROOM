import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { userPreferences } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

interface SummaryBody {
  totalAmount: number;
  currency?: string;
}

const WARM_SUMMARY_TRACE = { statements: 2, roundTrips: 2 };

let ctx: TestApp;
let asB: RequestFn;
let bEmail: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const b = await createInvitee(ctx, 'sumcur-invitee', 'Reader B');
  bEmail = b.email;
  asB = b.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function setCurrency(request: RequestFn, currencyUnit: string) {
  expect((await request('PUT', '/api/v1/settings', { currencyUnit })).status).toBe(200);
}

async function carWithExpense(): Promise<string> {
  const vehicleId = await seedVehicle(ctx, { make: 'Shared', model: 'Car', year: 2021 });
  const res = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'maintenance',
    expenseAmount: 75,
    date: '2024-06-01T00:00:00.000Z',
  });
  expect(res.status).toBe(201);
  return vehicleId;
}

async function shareWithB(vehicleId: string) {
  const invite = await ctx.authed('POST', '/api/v1/shares', {
    vehicleId,
    email: bEmail,
    level: 'viewer',
  });
  const inviteId = (await json<DataEnvelope<{ id: string }>>(invite)).data.id;
  expect((await asB('POST', `/api/v1/shares/${inviteId}/accept`)).status).toBe(200);
}

async function summaryOf(request: RequestFn, query = ''): Promise<SummaryBody> {
  const res = await request('GET', `/api/v1/expenses/summary?period=all${query}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<SummaryBody>>(res)).data;
}

describe('expense summary currency', () => {
  test("an owner's summary carries the owner's currency", async () => {
    const vehicleId = await carWithExpense();
    await setCurrency(ctx.authed, 'EUR');

    expect(await summaryOf(ctx.authed)).toMatchObject({ totalAmount: 75, currency: 'EUR' });
    expect(await summaryOf(ctx.authed, `&vehicleId=${vehicleId}`)).toMatchObject({
      totalAmount: 75,
      currency: 'EUR',
    });
  });

  test("a shared car's summary carries the owner's currency, not the viewer's", async () => {
    const vehicleId = await carWithExpense();
    await setCurrency(ctx.authed, 'EUR');
    await setCurrency(asB, 'GBP');
    await shareWithB(vehicleId);

    expect(await summaryOf(asB, `&vehicleId=${vehicleId}`)).toMatchObject({
      totalAmount: 75,
      currency: 'EUR',
    });
    expect(await summaryOf(asB)).toMatchObject({ totalAmount: 0, currency: 'GBP' });
  });

  test('after the owner changes currency, the next shared summary carries the new one at its scale', async () => {
    const vehicleId = await carWithExpense();
    await setCurrency(ctx.authed, 'EUR');
    await setCurrency(asB, 'GBP');
    await shareWithB(vehicleId);
    expect(await summaryOf(asB, `&vehicleId=${vehicleId}`)).toMatchObject({
      totalAmount: 75,
      currency: 'EUR',
    });

    await setCurrency(ctx.authed, 'JPY');

    expect(await summaryOf(asB, `&vehicleId=${vehicleId}`)).toMatchObject({
      totalAmount: 75,
      currency: 'JPY',
    });
    expect(await summaryOf(ctx.authed)).toMatchObject({ totalAmount: 75, currency: 'JPY' });
    expect(await summaryOf(asB)).toMatchObject({ totalAmount: 0, currency: 'GBP' });
  });

  async function summariesWithStoredCurrency(currencyUnit: string) {
    const vehicleId = await carWithExpense();
    await shareWithB(vehicleId);
    await appContext()
      .asyncDb.update(userPreferences)
      .set({ currencyUnit })
      .where(eq(userPreferences.userId, ctx.user.id));

    const calls: [RequestFn, string][] = [
      [ctx.authed, ''],
      [ctx.authed, `&vehicleId=${vehicleId}`],
      [asB, `&vehicleId=${vehicleId}`],
    ];
    const summaries: (SummaryBody & { query: string })[] = [];
    for (const [request, query] of calls) {
      summaries.push({ query, ...(await summaryOf(request, query)) });
    }
    return summaries;
  }

  test('a restored currency name that is not an ISO code is left out, at the same scale', async () => {
    for (const summary of await summariesWithStoredCurrency('Euro')) {
      expect({ query: summary.query, totalAmount: summary.totalAmount }).toEqual({
        query: summary.query,
        totalAmount: 75,
      });
      expect(summary).not.toHaveProperty('currency');
    }
  });

  test.each(['IQD', 'HRK'])(
    'a saved ISO code the settings list no longer offers (%s) is still reported, at the same scale',
    async (code) => {
      for (const { query, totalAmount, currency } of await summariesWithStoredCurrency(code)) {
        expect({ query, totalAmount, currency }).toEqual({
          query,
          totalAmount: 75,
          currency: code,
        });
      }
    }
  );

  test('adding the currency sends no extra statement on the warm summary paths', async () => {
    const vehicleId = await carWithExpense();
    await shareWithB(vehicleId);
    const calls: [RequestFn, string][] = [
      [ctx.authed, ''],
      [ctx.authed, `&vehicleId=${vehicleId}`],
      [asB, `&vehicleId=${vehicleId}`],
    ];
    for (const [request, query] of calls) {
      await summaryOf(request, query);
      const { live } = await traceStatements(() => summaryOf(request, query));
      expect({
        query,
        statements: live.sent.length,
        roundTrips: live.sent.length - live.riders.length,
      }).toEqual({ query, ...WARM_SUMMARY_TRACE });
    }
  });
});
