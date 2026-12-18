import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

const POLICY_FIELDS = [
  'policyNumber',
  'agentName',
  'agentPhone',
  'agentEmail',
  'claimsPhone',
  'roadsidePhone',
  'portalUrl',
  'renewalReminder',
];
const TERM_FIELDS = [
  'status',
  'cancelledOn',
  'premiumTotal',
  'paymentPlan',
  'firstDueDate',
  'feesTotal',
  'refundTotal',
  'policyNumberOverride',
  'coverageNotes',
];

interface PolicyBody extends Record<string, unknown> {
  id: string;
  terms: Record<string, unknown>[];
}

let ctx: TestApp;
let invitee: Invitee;
let vehicleId: string;
let policyId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  invitee = await createInvitee(ctx, 'structured-invitee');
  vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01',
        endDate: '2025-01-01',
        policyNumber: 'AC-1',
        totalCost: 600,
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  policyId = body.data.id;
  await ctx.sql.run(
    "UPDATE insurance_policies SET policy_number = 'AC-1', claims_phone = '555-0199' WHERE id = ?",
    [policyId]
  );
  await ctx.sql.run(
    "UPDATE insurance_terms SET premium_total = 60000, payment_plan = 'full', coverage_notes = 'x' WHERE policy_id = ?",
    [policyId]
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function expectHidden(policies: PolicyBody[]) {
  expect(policies.length).toBeGreaterThan(0);
  for (const policy of policies) {
    expect(Object.keys(policy).filter((key) => POLICY_FIELDS.includes(key))).toEqual([]);
    expect(policy.terms.length).toBeGreaterThan(0);
    for (const term of policy.terms) {
      expect(Object.keys(term).filter((key) => TERM_FIELDS.includes(key))).toEqual([]);
    }
  }
}

const list = async (res: Response) => (await json<DataEnvelope<PolicyBody[]>>(res)).data;
const one = async (res: Response) => [(await json<DataEnvelope<PolicyBody>>(res)).data];

describe('the new insurance fields stay out of the API until it shows them', () => {
  test('in the owner’s policy list, single policy and car view', async () => {
    expectHidden(await list(await ctx.authed('GET', '/api/v1/insurance')));
    expectHidden(await one(await ctx.authed('GET', `/api/v1/insurance/${policyId}`)));
    expectHidden(
      await list(await ctx.authed('GET', `/api/v1/insurance/vehicles/${vehicleId}/policies`))
    );
  });

  test('after the owner edits the policy', async () => {
    const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}`, { notes: 'edited' });
    expect(res.status).toBe(200);
    expectHidden(await one(res));
  });

  test.each(['co_owner', 'editor', 'viewer'] as const)(
    'for a %s the car is shared with',
    async (level) => {
      await invitee.acceptShare(vehicleId, level);
      const res = await invitee.request('GET', `/api/v1/insurance/vehicles/${vehicleId}/policies`);
      expect(res.status).toBe(200);
      expectHidden(await list(res));
    }
  );
});
