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

let ctx: TestApp;
let b: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  b = await createInvitee(ctx, 'ins-invitee');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface PolicyRow {
  id: string;
  terms: Array<{ id: string }>;
  termVehicleCoverage: Array<{ termId: string; vehicleId: string }>;
  vehicleIds: string[];
}

describe('insurance per-vehicle reads for shared vehicles', () => {
  test('a multi-vehicle policy is narrowed to the shared vehicle for a viewer', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'Shared', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'Private', model: 'CarB', year: 2022 });
    const policyRes = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Multi Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleA, vehicleB] },
        },
      ],
    });
    expect(policyRes.status).toBe(201);
    await b.acceptShare(vehicleA, 'viewer');

    const res = await b.request('GET', `/api/v1/insurance/vehicles/${vehicleA}/policies`);
    const body = await json<DataEnvelope<PolicyRow[]>>(res);
    expect(res.status).toBe(200);
    expect(body.data.length).toBe(1);
    const policy = body.data[0];
    expect(policy.vehicleIds).toEqual([vehicleA]);
    expect(policy.termVehicleCoverage.every((c) => c.vehicleId === vehicleA)).toBe(true);
    expect(policy.termVehicleCoverage.some((c) => c.vehicleId === vehicleB)).toBe(false);
    expect(policy.terms.length).toBe(1);
  });

  test('the owner reading the same vehicle sees the full policy', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'OwnA', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'OwnB', model: 'CarB', year: 2022 });
    await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Owner Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleA, vehicleB] },
        },
      ],
    });
    const body = await json<DataEnvelope<PolicyRow[]>>(
      await ctx.authed('GET', `/api/v1/insurance/vehicles/${vehicleA}/policies`)
    );
    expect(body.data.length).toBe(1);
    expect(body.data[0].vehicleIds.sort()).toEqual([vehicleA, vehicleB].sort());
  });

  test('a term covering only the owner other vehicle is dropped from the viewer view', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'Shared', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'Private', model: 'CarB', year: 2022 });
    await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Two Term Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleA] },
        },
        {
          startDate: '2023-01-01T00:00:00.000Z',
          endDate: '2024-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleB] },
        },
      ],
    });
    await b.acceptShare(vehicleA, 'editor');

    const body = await json<DataEnvelope<PolicyRow[]>>(
      await b.request('GET', `/api/v1/insurance/vehicles/${vehicleA}/policies`)
    );
    expect(body.data.length).toBe(1);
    const policy = body.data[0];
    expect(policy.terms.length).toBe(1);
    expect(policy.vehicleIds).toEqual([vehicleA]);
    expect(policy.termVehicleCoverage.every((c) => c.vehicleId === vehicleA)).toBe(true);
  });

  test('a stranger with no share gets a 404 on the per-vehicle policies list', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'NoShare', model: 'Car', year: 2021 });
    await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Private Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleId] },
        },
      ],
    });
    expect(
      (await b.request('GET', `/api/v1/insurance/vehicles/${vehicleId}/policies`)).status
    ).toBe(404);
  });

  test('a pending invite grants no insurance read', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Pending', model: 'Car', year: 2021 });
    await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Pending Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [vehicleId] },
        },
      ],
    });
    await ctx.authed('POST', '/api/v1/shares', { vehicleId, email: b.email, level: 'viewer' });
    expect(
      (await b.request('GET', `/api/v1/insurance/vehicles/${vehicleId}/policies`)).status
    ).toBe(404);
  });
});

const DETAIL_TERM_FIELDS = [
  'policyNumber',
  'coverageDescription',
  'deductibleAmount',
  'coverageLimit',
  'agentName',
  'agentPhone',
  'agentEmail',
  'totalCost',
  'monthlyCost',
  'premiumFrequency',
  'paymentAmount',
] as const;

type DetailedPolicy = Record<string, unknown> & {
  terms: Record<string, unknown>[];
};

async function createDetailedPolicy(vehicleId: string): Promise<void> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Detail Mutual',
    notes: 'Owner notes',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        policyNumber: 'DM-1',
        coverageDescription: 'Full coverage',
        deductibleAmount: 500,
        coverageLimit: 100000,
        agentName: 'Agent',
        agentPhone: '555-0100',
        agentEmail: 'agent@example.com',
        totalCost: 1200,
        monthlyCost: 100,
        premiumFrequency: 'Monthly',
        paymentAmount: 100,
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  expect(res.status).toBe(201);
}

async function readPolicy(
  request: (method: string, path: string) => Promise<Response>,
  vehicleId: string
): Promise<DetailedPolicy> {
  const res = await request('GET', `/api/v1/insurance/vehicles/${vehicleId}/policies`);
  const body = await json<DataEnvelope<DetailedPolicy[]>>(res);
  expect(res.status).toBe(200);
  expect(body.data.length).toBe(1);
  return body.data[0];
}

function expectSummaryOnly(policy: DetailedPolicy, who: string): void {
  expect(policy.company, who).toBe('Detail Mutual');
  expect(policy.notes ?? null, `${who} notes`).toBeNull();
  expect(policy.userId ?? null, `${who} owner`).toBeNull();
  expect(policy.terms.length, who).toBe(1);
  const term = policy.terms[0];
  expect(term.startDate, `${who} start`).toBeTruthy();
  expect(term.endDate, `${who} end`).toBeTruthy();
  for (const field of DETAIL_TERM_FIELDS) {
    expect(term[field] ?? null, `${who} ${field}`).toBeNull();
  }
}

function expectDetails(policy: DetailedPolicy, who: string): void {
  expect(policy.notes, `${who} notes`).toBe('Owner notes');
  const term = policy.terms[0];
  expect(term.policyNumber, `${who} number`).toBe('DM-1');
  expect(term.agentName, `${who} agent`).toBe('Agent');
  expect(term.totalCost, `${who} total`).toBe(1200);
}

function expectCarDetails(policy: DetailedPolicy, vehicleId: string, who: string): void {
  expect(policy.notes ?? null, `${who} notes`).toBeNull();
  expect(policy.userId ?? null, `${who} owner`).toBeNull();
  expect(policy.policyNumber, `${who} policy number`).toBe('DM-1');
  const term = policy.terms[0];
  expect(term.policyNumber, `${who} number`).toBe('DM-1');
  expect(term.premiumShares, `${who} share`).toEqual([{ vehicleId, amount: 1200 }]);
  expect(term.coverages, `${who} coverages`).toEqual([
    expect.objectContaining({ code: 'other', deductible: 500, vehicleId: null }),
    expect.objectContaining({ code: 'other', limitAmount: 100000, vehicleId: null }),
  ]);
  for (const field of DETAIL_TERM_FIELDS.filter((f) => f !== 'policyNumber')) {
    expect(term[field] ?? null, `${who} ${field}`).toBeNull();
  }
}

describe('insurance details on a shared vehicle follow the share level', () => {
  test('the owner sees every detail', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Own', model: 'Car', year: 2021 });
    await createDetailedPolicy(vehicleId);
    const policy = await readPolicy(ctx.authed, vehicleId);
    expectDetails(policy, 'owner');
    expect(policy.terms[0].deductibleAmount).toBe(500);
  });

  for (const level of ['viewer', 'editor'] as const) {
    test(`the ${level} role without insurance access sees only the carrier and term dates`, async () => {
      const vehicleId = await seedVehicle(ctx, { make: 'Shared', model: level, year: 2021 });
      await createDetailedPolicy(vehicleId);
      await b.acceptShare(vehicleId, level);
      expectSummaryOnly(await readPolicy(b.request, vehicleId), level);
    });

    test(`the ${level} role granted insurance access sees this car's details only`, async () => {
      const vehicleId = await seedVehicle(ctx, { make: 'Granted', model: level, year: 2021 });
      await createDetailedPolicy(vehicleId);
      await b.acceptShare(vehicleId, level);
      await overrideOn(ctx, vehicleId, b, 'vehicle.insurance.read', 'allow');
      expectCarDetails(await readPolicy(b.request, vehicleId), vehicleId, level);
    });
  }

  test("a co-owner sees this car's details only", async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'CoOwn', model: 'Car', year: 2021 });
    await createDetailedPolicy(vehicleId);
    await b.acceptShare(vehicleId, 'co_owner');
    expectCarDetails(await readPolicy(b.request, vehicleId), vehicleId, 'co_owner');
  });

  test('a co-owner with insurance access turned off sees only the carrier and term dates', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'CoOff', model: 'Car', year: 2021 });
    await createDetailedPolicy(vehicleId);
    await b.acceptShare(vehicleId, 'co_owner');
    await overrideOn(ctx, vehicleId, b, 'vehicle.insurance.read', 'deny');
    expectSummaryOnly(await readPolicy(b.request, vehicleId), 'co_owner off');
  });
});

interface ClaimRow {
  id: string;
  vehicleId: string | null;
}

async function createTwoVehiclePolicy(vehicleA: string, vehicleB: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Claims Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        vehicleCoverage: { vehicleIds: [vehicleA, vehicleB] },
      },
    ],
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function fileClaim(policyId: string, claimType: string, vehicleId?: string): Promise<string> {
  const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/claims`, {
    claimDate: '2024-06-01T00:00:00.000Z',
    claimType,
    ...(vehicleId ? { vehicleId } : {}),
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

describe('insurance claim reads for shared vehicles', () => {
  test('a viewer with insurance read sees only claims attributed to the shared vehicle', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'Shared', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'Private', model: 'CarB', year: 2022 });
    const policyId = await createTwoVehiclePolicy(vehicleA, vehicleB);
    const claimA = await fileClaim(policyId, 'collision', vehicleA);
    await fileClaim(policyId, 'theft', vehicleB);
    await fileClaim(policyId, 'weather');
    await b.acceptShare(vehicleA, 'viewer');
    const without = await json<DataEnvelope<ClaimRow[]>>(
      await b.request('GET', `/api/v1/insurance/${policyId}/claims`)
    );
    expect(without.data).toEqual([]);
    await overrideOn(ctx, vehicleA, b, 'vehicle.insurance.read', 'allow');

    const res = await b.request('GET', `/api/v1/insurance/${policyId}/claims`);
    const body = await json<DataEnvelope<ClaimRow[]>>(res);
    expect(res.status).toBe(200);
    expect(body.data.length).toBe(1);
    expect(body.data[0].id).toBe(claimA);
    expect(body.data[0].vehicleId).toBe(vehicleA);
  });

  test('the owner reading the same policy sees all claims', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'OwnA', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'OwnB', model: 'CarB', year: 2022 });
    const policyId = await createTwoVehiclePolicy(vehicleA, vehicleB);
    await fileClaim(policyId, 'collision', vehicleA);
    await fileClaim(policyId, 'theft', vehicleB);
    await fileClaim(policyId, 'weather');

    const body = await json<DataEnvelope<ClaimRow[]>>(
      await ctx.authed('GET', `/api/v1/insurance/${policyId}/claims`)
    );
    expect(body.data.length).toBe(3);
  });

  test('an editor with insurance read can also read the shared vehicle claims', async () => {
    const vehicleA = await seedVehicle(ctx, { make: 'Shared', model: 'CarA', year: 2021 });
    const vehicleB = await seedVehicle(ctx, { make: 'Private', model: 'CarB', year: 2022 });
    const policyId = await createTwoVehiclePolicy(vehicleA, vehicleB);
    const claimA = await fileClaim(policyId, 'collision', vehicleA);
    await fileClaim(policyId, 'theft', vehicleB);
    await b.acceptShare(vehicleA, 'editor');
    await overrideOn(ctx, vehicleA, b, 'vehicle.insurance.read', 'allow');

    const body = await json<DataEnvelope<ClaimRow[]>>(
      await b.request('GET', `/api/v1/insurance/${policyId}/claims`)
    );
    expect(body.data.length).toBe(1);
    expect(body.data[0].id).toBe(claimA);
  });

  test('a stranger with no share to any covered vehicle gets a 404 on the claims list', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'NoShare', model: 'Car', year: 2021 });
    const policyId = await createTwoVehiclePolicy(
      vehicleId,
      await seedVehicle(ctx, { make: 'NoShare2', model: 'Car', year: 2022 })
    );
    await fileClaim(policyId, 'collision', vehicleId);
    expect((await b.request('GET', `/api/v1/insurance/${policyId}/claims`)).status).toBe(404);
  });

  test('a pending invite grants no claims read', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Pending', model: 'Car', year: 2021 });
    const policyId = await createTwoVehiclePolicy(
      vehicleId,
      await seedVehicle(ctx, { make: 'Pending2', model: 'Car', year: 2022 })
    );
    await fileClaim(policyId, 'collision', vehicleId);
    await ctx.authed('POST', '/api/v1/shares', { vehicleId, email: b.email, level: 'viewer' });
    expect((await b.request('GET', `/api/v1/insurance/${policyId}/claims`)).status).toBe(404);
  });
});
