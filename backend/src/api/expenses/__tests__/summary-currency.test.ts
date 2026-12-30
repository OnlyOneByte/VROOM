import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { traceStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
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

const budgets: { routes: Record<string, { sqlite: number; postgres: number }> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();
const SUMMARY_BUDGET =
  budgets.routes['GET /api/v1/expenses/summary']?.[ON_POSTGRES ? 'postgres' : 'sqlite'];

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

  test('after the owner changes currency, the next shared summary carries the new one', async () => {
    const vehicleId = await carWithExpense();
    await setCurrency(ctx.authed, 'EUR');
    await setCurrency(asB, 'GBP');
    await shareWithB(vehicleId);
    expect((await summaryOf(asB, `&vehicleId=${vehicleId}`)).currency).toBe('EUR');

    await setCurrency(ctx.authed, 'CHF');

    expect((await summaryOf(asB, `&vehicleId=${vehicleId}`)).currency).toBe('CHF');
    expect((await summaryOf(ctx.authed)).currency).toBe('CHF');
  });

  test('adding the currency stays within the route budget', async () => {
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
      expect({ query, ok: live.sent.length <= SUMMARY_BUDGET }).toEqual({ query, ok: true });
    }
  });
});
