import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Coverage {
  id: string;
  code: string;
  label: string | null;
  deductible: number | null;
  limitAmount: number | null;
  fromBefore: boolean;
}

interface Policy {
  id: string;
  terms: { id: string; coverages: Coverage[] }[];
}

async function seedPolicy(vehicleId: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        deductibleAmount: 500,
        coverageLimit: 100000,
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Policy>>(res)).data.id;
}

const legacyRows = (policy: Policy) =>
  policy.terms
    .flatMap((t) => t.coverages)
    .filter((c) => c.code === 'other')
    .map(({ label, deductible, limitAmount, fromBefore }) => ({
      label,
      deductible,
      limitAmount,
      fromBefore,
    }))
    .sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));

async function readPolicy(policyId: string): Promise<Policy> {
  const res = await ctx.authed('GET', `/api/v1/insurance/${policyId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Policy>>(res)).data;
}

describe('confirming coverages carried over from the old fields', () => {
  test('clears the flag and the label suffix, and the saved policy matches the response', async () => {
    const policyId = await seedPolicy(await seedVehicle(ctx));
    expect(legacyRows(await readPolicy(policyId)).every((c) => c.fromBefore)).toBe(true);

    const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/coverages/confirm`);
    expect(res.status).toBe(200);
    const confirmed = legacyRows((await json<DataEnvelope<Policy>>(res)).data);
    expect(confirmed).toEqual([
      { label: 'Coverage limit', deductible: null, limitAmount: 100000, fromBefore: false },
      { label: 'Deductible', deductible: 500, limitAmount: null, fromBefore: false },
    ]);
    expect(legacyRows(await readPolicy(policyId))).toEqual(confirmed);
  });

  test('confirming again changes nothing', async () => {
    const policyId = await seedPolicy(await seedVehicle(ctx));
    await ctx.authed('POST', `/api/v1/insurance/${policyId}/coverages/confirm`);
    const first = legacyRows(await readPolicy(policyId));
    const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/coverages/confirm`);
    expect(res.status).toBe(200);
    expect(legacyRows(await readPolicy(policyId))).toEqual(first);
  });

  test('only the policy owner can confirm', async () => {
    const vehicleId = await seedVehicle(ctx);
    const policyId = await seedPolicy(vehicleId);
    const member = await createInvitee(ctx, 'confirm-member');
    await member.acceptShare(vehicleId, 'co_owner');

    const res = await member.request('POST', `/api/v1/insurance/${policyId}/coverages/confirm`);
    expect(res.status).toBe(404);
    expect(legacyRows(await readPolicy(policyId)).every((c) => c.fromBefore)).toBe(true);
  });

  test('a missing policy is a 404', async () => {
    const res = await ctx.authed('POST', '/api/v1/insurance/no-such-policy/coverages/confirm');
    expect(res.status).toBe(404);
  });
});
