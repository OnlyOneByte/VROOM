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
  vehicleId: string | null;
  code: string;
  label: string | null;
  limitPerPerson: number | null;
  limitPerAccident: number | null;
  limitAmount: number | null;
  limitPerDay: number | null;
  deductible: number | null;
  fromBefore: boolean;
}

interface Term {
  id: string;
  deductibleAmount: number | null;
  coverageLimit: number | null;
  coverages: Coverage[];
  discounts: { label: string; amount: number | null }[];
}

interface Policy {
  id: string;
  claimsPhone: string | null;
  roadsidePhone: string | null;
  portalUrl: string | null;
  terms: Term[];
  drivers: { name: string; relationship: string | null; excluded: boolean; position: number }[];
}

async function seedPolicy(vehicleIds: string[]): Promise<Policy> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        deductibleAmount: 500,
        coverageLimit: 100000,
        vehicleCoverage: { vehicleIds },
      },
    ],
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Policy>>(res)).data;
}

async function readPolicy(policyId: string): Promise<Policy> {
  const res = await ctx.authed('GET', `/api/v1/insurance/${policyId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Policy>>(res)).data;
}

const termPath = (policy: Policy) =>
  `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id}/details`;

const shape = ({ vehicleId, code, label, deductible, limitAmount, fromBefore }: Coverage) => ({
  vehicleId,
  code,
  label,
  deductible,
  limitAmount,
  fromBefore,
});

describe('saving a term’s coverages and discounts', () => {
  test('replaces the carried-over rows, keeps the order sent, and matches a fresh read', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: null, code: 'bi', limitPerPerson: 100000, limitPerAccident: 300000 },
        { vehicleId: camry, code: 'collision', deductible: 500 },
        { vehicleId: civic, code: 'collision', deductible: 1000 },
        { vehicleId: null, code: 'other', label: 'Pet injury', limitAmount: 1000 },
      ],
      discounts: [
        { label: 'Multi-car', amount: 40.5 },
        { label: 'Good driver', amount: null },
      ],
    });
    expect(res.status).toBe(200);
    const saved = (await json<DataEnvelope<Policy>>(res)).data;
    const term = saved.terms[0] as Term;
    expect(term.coverages.map(shape)).toEqual([
      {
        vehicleId: null,
        code: 'bi',
        label: null,
        deductible: null,
        limitAmount: null,
        fromBefore: false,
      },
      {
        vehicleId: camry,
        code: 'collision',
        label: null,
        deductible: 500,
        limitAmount: null,
        fromBefore: false,
      },
      {
        vehicleId: civic,
        code: 'collision',
        label: null,
        deductible: 1000,
        limitAmount: null,
        fromBefore: false,
      },
      {
        vehicleId: null,
        code: 'other',
        label: 'Pet injury',
        deductible: null,
        limitAmount: 1000,
        fromBefore: false,
      },
    ]);
    expect(term.coverages[0]).toMatchObject({ limitPerPerson: 100000, limitPerAccident: 300000 });
    expect(term.discounts).toMatchObject([
      { label: 'Multi-car', amount: 40.5 },
      { label: 'Good driver', amount: null },
    ]);
    expect(term).toMatchObject({ deductibleAmount: null, coverageLimit: null });
    expect(await readPolicy(policy.id)).toEqual(saved);
  });

  test('saving the same coverages and discounts twice replaces them in place', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const body = {
      coverages: [
        { vehicleId: null, code: 'bi', limitPerPerson: 50000, limitPerAccident: 100000 },
        { vehicleId: camry, code: 'collision', deductible: 500 },
      ],
      discounts: [{ label: 'Multi-car', amount: 40 }],
    };
    expect((await ctx.authed('PUT', termPath(policy), body)).status).toBe(200);
    const first = await readPolicy(policy.id);
    const again = await ctx.authed('PUT', termPath(policy), {
      ...body,
      coverages: [{ ...body.coverages[1], deductible: 750 }, body.coverages[0]],
    });
    expect(again.status).toBe(200);
    const term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages.map((c) => [c.code, c.deductible])).toEqual([
      ['collision', 750],
      ['bi', null],
    ]);
    expect(term?.discounts).toEqual(first.terms[0]?.discounts as Term['discounts']);
  });

  test('saving the term again later does not bring the carried-over rows back', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 250 }],
    });
    const edit = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id}`,
      { policyNumber: 'HM-1' }
    );
    expect(edit.status).toBe(200);
    const coverages = (await readPolicy(policy.id)).terms[0]?.coverages ?? [];
    expect(coverages.map((c) => [c.code, c.deductible])).toEqual([['collision', 250]]);
  });

  test('sending only discounts leaves the coverages alone', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const before = (await readPolicy(policy.id)).terms[0]?.coverages;
    const res = await ctx.authed('PUT', termPath(policy), { discounts: [{ label: 'Paperless' }] });
    expect(res.status).toBe(200);
    const after = (await readPolicy(policy.id)).terms[0];
    expect(after?.coverages).toEqual(before as Coverage[]);
    expect(after?.discounts).toMatchObject([{ label: 'Paperless', amount: null }]);
  });

  test('refuses a car that is not on the term, and a coverage listed twice for one car', async () => {
    const camry = await seedVehicle(ctx);
    const other = await seedVehicle(ctx, { model: 'Rio' });
    const policy = await seedPolicy([camry]);
    const before = await readPolicy(policy.id);

    const stranger = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: other, code: 'collision', deductible: 500 }],
    });
    expect(stranger.status).toBe(400);
    const twice = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: camry, code: 'collision', deductible: 500 },
        { vehicleId: camry, code: 'collision', deductible: 250 },
      ],
    });
    expect(twice.status).toBe(400);
    expect(await readPolicy(policy.id)).toEqual(before);
  });

  test('stores amounts in the owner’s currency units', async () => {
    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })).status).toBe(200);
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const fractional = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 500.5 }],
    });
    expect(fractional.status).toBe(400);
    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 50000 }],
    });
    expect(res.status).toBe(200);
    expect((await readPolicy(policy.id)).terms[0]?.coverages[0]?.deductible).toBe(50000);
  });

  test('only the owner can save, and a term from another policy is a 404', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const second = await seedPolicy([camry]);
    const member = await createInvitee(ctx, 'details-member');
    await member.acceptShare(camry, 'co_owner');
    const before = await readPolicy(policy.id);
    const body = { coverages: [] };

    expect((await member.request('PUT', termPath(policy), body)).status).toBe(404);
    const crossed = `/api/v1/insurance/${policy.id}/terms/${second.terms[0]?.id}/details`;
    expect((await ctx.authed('PUT', crossed, body)).status).toBe(404);
    expect(await readPolicy(policy.id)).toEqual(before);
  });
});

describe('saving a policy’s phone numbers and drivers', () => {
  test('sets the numbers and drivers in order, then clears them', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const path = `/api/v1/insurance/${policy.id}/details`;
    const res = await ctx.authed('PUT', path, {
      claimsPhone: '1-800-555-0142',
      roadsidePhone: '1-800-TOW-TRUCK',
      portalUrl: 'https://example.com/policy',
      drivers: [
        { name: 'Sam', relationship: 'Spouse' },
        { name: 'Alex', excluded: true },
      ],
    });
    expect(res.status).toBe(200);
    const saved = (await json<DataEnvelope<Policy>>(res)).data;
    expect(saved).toMatchObject({
      claimsPhone: '1-800-555-0142',
      roadsidePhone: '1-800-TOW-TRUCK',
      portalUrl: 'https://example.com/policy',
    });
    expect(saved.drivers).toEqual([
      expect.objectContaining({
        name: 'Sam',
        relationship: 'Spouse',
        excluded: false,
        position: 0,
      }),
      expect.objectContaining({ name: 'Alex', relationship: null, excluded: true, position: 1 }),
    ]);
    expect(await readPolicy(policy.id)).toEqual(saved);

    const cleared = await ctx.authed('PUT', path, { roadsidePhone: null, drivers: [] });
    expect(cleared.status).toBe(200);
    const after = await readPolicy(policy.id);
    expect(after).toMatchObject({
      claimsPhone: '1-800-555-0142',
      roadsidePhone: null,
      drivers: [],
    });
  });

  test('the portal link must be a web address, and an empty one clears it', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const path = `/api/v1/insurance/${policy.id}/details`;
    for (const portalUrl of ['ftp://example.com/policy', 'mailto:agent@example.com', 'example']) {
      expect((await ctx.authed('PUT', path, { portalUrl })).status).toBe(400);
    }
    const set = await ctx.authed('PUT', path, { portalUrl: 'https://example.com/policy' });
    expect(set.status).toBe(200);
    expect((await ctx.authed('PUT', path, { portalUrl: '' })).status).toBe(200);
    expect((await readPolicy(policy.id)).portalUrl).toBeNull();
  });

  test('only the owner can save', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const member = await createInvitee(ctx, 'details-driver');
    await member.acceptShare(camry, 'co_owner');
    const res = await member.request('PUT', `/api/v1/insurance/${policy.id}/details`, {
      drivers: [{ name: 'Mallory' }],
    });
    expect(res.status).toBe(404);
    expect((await readPolicy(policy.id)).drivers).toEqual([]);
  });
});
