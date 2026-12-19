import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { overrideOn } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';

interface PolicyBody extends Record<string, unknown> {
  id: string;
  terms: (Record<string, unknown> & {
    vehicles?: Record<string, unknown>[];
    coverages?: Record<string, unknown>[];
  })[];
}

const SUMMARY_POLICY = [
  'claimsPhone',
  'company',
  'createdAt',
  'id',
  'isActive',
  'roadsidePhone',
  'termVehicleCoverage',
  'terms',
  'updatedAt',
  'vehicleIds',
];
const SUMMARY_TERM = ['cancelledOn', 'endDate', 'id', 'policyId', 'startDate', 'status'];
const DETAIL_TERM = [
  ...SUMMARY_TERM,
  'coverages',
  'firstDueDate',
  'paymentPlan',
  'policyNumber',
  'premiumShares',
  'vehicles',
];

let ctx: TestApp;
let invitee: Invitee;
let shared: string;
let other: string;
let policyId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  invitee = await createInvitee(ctx, 'visibility-invitee');
  shared = await seedVehicle(ctx, { make: 'Honda' });
  other = await seedVehicle(ctx, { make: 'Mazda' });
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    notes: 'Owner only',
    terms: [
      {
        startDate: '2024-01-01',
        endDate: '2025-01-01',
        policyNumber: 'AC-1',
        agentName: 'Pat',
        totalCost: 600,
        premiumFrequency: 'Monthly',
        coverageDescription: 'Both cars',
        vehicleCoverage: { vehicleIds: [shared, other] },
      },
    ],
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  policyId = body.data.id;
  const termId = String(body.data.terms[0]?.id);
  const run = (statement: string, params: string[]) => ctx.sql.run(statement, params);
  await run(
    "UPDATE insurance_policies SET claims_phone = '555-0199', roadside_phone = '555-0111', portal_url = 'https://example.com' WHERE id = ?",
    [policyId]
  );
  await run("UPDATE insurance_term_vehicles SET lienholder = 'Bank' WHERE term_id = ?", [termId]);
  await run(
    "INSERT INTO insurance_coverages (id, term_id, vehicle_id, code, deductible) VALUES ('cov-shared', ?, ?, 'collision', 50000), ('cov-other', ?, ?, 'collision', 100000)",
    [termId, shared, termId, other]
  );
  await run(
    "INSERT INTO insurance_coverages (id, term_id, code, limit_per_person, limit_per_accident) VALUES ('cov-bi', ?, 'bi', 10000000, 30000000)",
    [termId]
  );
  await run(
    "INSERT INTO insurance_policy_drivers (id, policy_id, name, position) VALUES ('drv', ?, 'Sam', 0)",
    [policyId]
  );
  await run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('disc', ?, 'Multi-car', 2500)",
    [termId]
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const list = async (res: Response) => {
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<PolicyBody[]>>(res)).data;
};
const keys = (row: Record<string, unknown>) => Object.keys(row).sort();

describe('who sees which insurance fields', () => {
  test('the owner sees the structured fields in the list, the policy and the car view', async () => {
    const one = await ctx.authed('GET', `/api/v1/insurance/${policyId}`);
    const views = [
      ...(await list(await ctx.authed('GET', '/api/v1/insurance'))),
      (await json<DataEnvelope<PolicyBody>>(one)).data,
      ...(await list(await ctx.authed('GET', `/api/v1/insurance/vehicles/${shared}/policies`))),
    ];
    for (const policy of views) {
      expect(policy).toMatchObject({
        policyNumber: 'AC-1',
        agentName: 'Pat',
        claimsPhone: '555-0199',
        portalUrl: 'https://example.com',
        renewalReminder: false,
        notes: 'Owner only',
        drivers: [expect.objectContaining({ name: 'Sam' })],
      });
      const [term] = policy.terms;
      expect(term).toMatchObject({
        premiumTotal: 600,
        paymentPlan: 'monthly',
        coverageNotes: 'Both cars',
        discounts: [{ id: 'disc', label: 'Multi-car', amount: 25 }],
      });
      expect(term?.vehicles).toHaveLength(2);
      expect(term?.vehicles?.[0]).toMatchObject({ premiumAmount: 300, lienholder: 'Bank' });
      expect(term?.coverages?.map((c) => c.id).sort()).toEqual([
        'cov-bi',
        'cov-other',
        'cov-shared',
      ]);
    }
  });

  test.each(['co_owner', 'editor', 'viewer'] as const)(
    'a %s without insurance access sees only the carrier, dates and phone numbers',
    async (level) => {
      await invitee.acceptShare(shared, level);
      await overrideOn(ctx, shared, invitee, 'vehicle.insurance.read', 'deny');
      const [policy] = await list(
        await invitee.request('GET', `/api/v1/insurance/vehicles/${shared}/policies`)
      );
      expect(keys(policy ?? { terms: [] })).toEqual(SUMMARY_POLICY);
      expect(keys(policy?.terms[0] ?? {})).toEqual(SUMMARY_TERM);
    }
  );

  test.each(['co_owner', 'editor', 'viewer'] as const)(
    "a %s with insurance access sees this car's number, share and coverages, and nothing about the other car",
    async (level) => {
      await invitee.acceptShare(shared, level);
      await overrideOn(ctx, shared, invitee, 'vehicle.insurance.read', 'allow');
      const [policy] = await list(
        await invitee.request('GET', `/api/v1/insurance/vehicles/${shared}/policies`)
      );
      expect(keys(policy ?? { terms: [] })).toEqual([...SUMMARY_POLICY, 'policyNumber'].sort());
      const term = policy?.terms[0] ?? {};
      expect(keys(term)).toEqual([...DETAIL_TERM].sort());
      expect(term.premiumShares).toEqual([{ vehicleId: shared, amount: 300 }]);
      expect(term.vehicles).toEqual([
        { vehicleId: shared, premiumAmount: 300, addedOn: null, removedOn: null },
      ]);
      expect((term.coverages ?? []).map((c) => c.id).sort()).toEqual(['cov-bi', 'cov-shared']);
      expect(JSON.stringify(policy)).not.toContain(other);
    }
  );
});
