import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { seedVehicle } from '../../test-helpers/seed';
import { pinProcessTimeZone } from './pin-process-time-zone';

const KIRITIMATI = 'Pacific/Kiritimati';
const OCT_1_2025_NOON = '2025-09-30T22:00:00.000Z';
const APR_1_2026_NOON = '2026-03-31T22:00:00.000Z';
const OCT_1_2026_NOON = '2026-09-30T22:00:00.000Z';
const APR_1_2027_NOON = '2027-03-31T22:00:00.000Z';
const MAR_1_2026_NOON = '2026-02-28T22:00:00.000Z';
const MAR_1_2028_NOON = '2028-02-29T22:00:00.000Z';

interface PolicyBody {
  id: string;
  terms: Array<{ id: string; startDate: string }>;
}

let ctx: TestApp;
let vehicleId: string;

pinProcessTimeZone('Pacific/Auckland');

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { nickname: 'Hilux' });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function rememberOwnerZone(timeZone: string): Promise<void> {
  await ctx.sql.run('UPDATE users SET time_zone = ? WHERE id = ?', [timeZone, ctx.user.id]);
}

async function storedPremium(termId: string): Promise<number> {
  const rows = (await ctx.sql.all(
    `SELECT expense_amount FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?`,
    [termId]
  )) as Array<{ expense_amount: number }>;
  return rows.reduce((sum, row) => sum + Number(row.expense_amount), 0);
}

function monthlyTerm(startDate: string, endDate: string, monthlyCost: number) {
  return { startDate, endDate, monthlyCost, vehicleCoverage: { vehicleIds: [vehicleId] } };
}

async function createPolicy(monthlyCost: number): Promise<{ policyId: string; termId: string }> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Kiribati Insurance',
    terms: [monthlyTerm(OCT_1_2025_NOON, APR_1_2026_NOON, monthlyCost)],
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termId: body.data.terms[0]?.id as string };
}

describe('premiums saved by a UTC+14 owner bill the months of the owner calendar', () => {
  test('creating a $100/month term from local Oct 1 to Apr 1 stores six months', async () => {
    await rememberOwnerZone(KIRITIMATI);
    const { termId } = await createPolicy(100);
    expect(await storedPremium(termId)).toBe(60_000);
  });

  test('changing the monthly cost recalculates six months, not seven', async () => {
    const { policyId, termId } = await createPolicy(100);
    await rememberOwnerZone(KIRITIMATI);
    const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      monthlyCost: 120,
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(termId)).toBe(72_000);
  });

  test('adding a renewal from local Oct 1 to Apr 1 stores six months', async () => {
    await rememberOwnerZone(KIRITIMATI);
    const { policyId } = await createPolicy(100);
    const res = await ctx.authed(
      'POST',
      `/api/v1/insurance/${policyId}/terms`,
      monthlyTerm(OCT_1_2026_NOON, APR_1_2027_NOON, 110)
    );
    const body = await json<DataEnvelope<PolicyBody>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    const renewal = body.data.terms.find((t) => t.startDate === OCT_1_2026_NOON);
    expect(await storedPremium(renewal?.id as string)).toBe(66_000);
  });

  test('a local 24-month term passes the term-length limit', async () => {
    await rememberOwnerZone(KIRITIMATI);
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Kiribati Insurance',
      terms: [monthlyTerm(MAR_1_2026_NOON, MAR_1_2028_NOON, 100)],
    });
    const body = await json<DataEnvelope<PolicyBody>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(await storedPremium(body.data.terms[0]?.id as string)).toBe(240_000);
  });

  test('an owner with no remembered zone keeps the UTC month count', async () => {
    const { termId } = await createPolicy(100);
    expect(await storedPremium(termId)).toBe(70_000);
  });

  test('an unrelated edit after the zone changes leaves the stored premium alone', async () => {
    const { policyId, termId } = await createPolicy(100);
    await rememberOwnerZone(KIRITIMATI);
    const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      policyNumber: 'KI-1',
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(termId)).toBe(70_000);
  });
});
