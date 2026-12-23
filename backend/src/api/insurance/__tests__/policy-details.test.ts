import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { overrideOn } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';

type Row = Record<string, unknown>;
interface Term extends Row {
  id: string;
  coverages: Row[];
  discounts?: Row[];
}
interface Policy extends Row {
  id: string;
  terms: Term[];
  drivers?: Row[];
}

let ctx: TestApp;
let carA: string;
let carB: string;
let offTerm: string;
let policyId: string;
let termId: string;

const termPath = () => `/api/v1/insurance/${policyId}/terms/${termId}/details`;
const policyPath = () => `/api/v1/insurance/${policyId}/details`;

async function createPolicy(cars: string[], extra: Row = {}) {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01',
        endDate: '2025-01-01',
        totalCost: 600,
        vehicleCoverage: { vehicleIds: cars },
        ...extra,
      },
    ],
  });
  const body = await json<DataEnvelope<Policy>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data;
}

async function put(path: string, body: unknown, as = ctx.authed) {
  const res = await as('PUT', path, body);
  return { status: res.status, body: await json<DataEnvelope<Policy> & { message?: string }>(res) };
}

async function fresh(): Promise<Policy> {
  const res = await ctx.authed('GET', `/api/v1/insurance/${policyId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Policy>>(res)).data;
}

const termOf = (policy: Policy) => policy.terms.find((t) => t.id === termId) as Term;
const strip = (rows: Row[]) =>
  rows.map(({ id: _id, createdAt: _c, updatedAt: _u, ...rest }) => rest);

beforeEach(async () => {
  ctx = await createTestApp();
  carA = await seedVehicle(ctx, { make: 'Honda' });
  carB = await seedVehicle(ctx, { make: 'Mazda' });
  offTerm = await seedVehicle(ctx, { make: 'Kia' });
  const policy = await createPolicy([carA, carB]);
  policyId = policy.id;
  termId = String(policy.terms[0]?.id);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const COVERAGES = [
  { code: 'bi', limitPerPerson: 100000, limitPerAccident: 300000 },
  { vehicleId: null, code: 'other', label: 'Towing', limitAmount: 75.5 },
  { vehicleId: null, code: 'other', label: 'Rideshare' },
];

describe('saving a term’s coverages and discounts', () => {
  test('the response matches a fresh read and lists rows in the order sent', async () => {
    const coverages: Row[] = [
      { vehicleId: carB, code: 'comprehensive', deductible: 250 },
      { vehicleId: carA, code: 'collision', deductible: 500 },
      ...COVERAGES,
      { vehicleId: carA, code: 'comprehensive', deductible: 100 },
    ];
    const discounts = [
      { label: 'Safe driver', amount: 40 },
      { label: 'Multi-car', amount: 12.25 },
      { label: 'Paperless' },
    ];
    const saved = await put(termPath(), { coverages, discounts });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toEqual(await fresh());
    const term = termOf(saved.body.data);
    expect(term.coverages.map((c) => [c.vehicleId ?? null, c.code, c.label ?? null])).toEqual(
      coverages.map((c) => [c.vehicleId ?? null, c.code, c.label ?? null])
    );
    expect(term.coverages[2]).toMatchObject({ limitPerPerson: 100000, limitPerAccident: 300000 });
    expect(term.coverages[3]).toMatchObject({ limitAmount: 75.5, fromBefore: false });
    expect(strip(term.discounts ?? [])).toEqual([
      { label: 'Safe driver', amount: 40 },
      { label: 'Multi-car', amount: 12.25 },
      { label: 'Paperless', amount: null },
    ]);

    const reversed = [...coverages].reverse();
    const again = await put(termPath(), { coverages: reversed });
    expect(again.status).toBe(200);
    expect(termOf(await fresh()).coverages.map((c) => c.code)).toEqual(reversed.map((c) => c.code));
  });

  test('re-saving the same coverage keys replaces the rows instead of clashing', async () => {
    const coverages = [{ vehicleId: carA, code: 'collision', deductible: 500 }, COVERAGES[0]];
    expect((await put(termPath(), { coverages })).status).toBe(200);
    const second = await put(termPath(), {
      coverages: [{ ...coverages[0], deductible: 1000 }, coverages[1]],
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const term = termOf(await fresh());
    expect(term.coverages).toHaveLength(2);
    expect(term.coverages[0]).toMatchObject({ code: 'collision', deductible: 1000 });
  });

  test('a list left out is kept, and each list can be saved by itself', async () => {
    await put(termPath(), {
      coverages: [COVERAGES[0]],
      discounts: [{ label: 'Safe driver', amount: 40 }],
    });
    const before = termOf(await fresh());
    expect((await put(termPath(), { discounts: [{ label: 'Loyalty', amount: 5 }] })).status).toBe(
      200
    );
    const afterDiscounts = termOf(await fresh());
    expect(afterDiscounts.coverages).toEqual(before.coverages);
    expect(strip(afterDiscounts.discounts ?? [])).toEqual([{ label: 'Loyalty', amount: 5 }]);

    expect((await put(termPath(), { coverages: [] })).status).toBe(200);
    const afterCoverages = termOf(await fresh());
    expect(afterCoverages.coverages).toEqual([]);
    expect(afterCoverages.discounts).toEqual(afterDiscounts.discounts);
  });

  test('saving coverages clears the old single fields, and a later term save keeps them gone', async () => {
    const legacy = await createPolicy([carA], {
      startDate: '2025-02-01',
      endDate: '2026-01-01',
      deductibleAmount: 500,
      coverageLimit: 100000,
    });
    policyId = legacy.id;
    termId = String(legacy.terms[0]?.id);
    expect(termOf(await fresh()).coverages.map((c) => c.fromBefore)).toEqual([true, true]);

    expect((await put(termPath(), { discounts: [] })).status).toBe(200);
    expect(termOf(await fresh())).toMatchObject({ deductibleAmount: 500, coverageLimit: 100000 });

    expect((await put(termPath(), { coverages: [COVERAGES[0]] })).status).toBe(200);
    const cleared = termOf(await fresh());
    expect(cleared).toMatchObject({ deductibleAmount: null, coverageLimit: null });
    expect(cleared.coverages.map((c) => c.code)).toEqual(['bi']);

    const edit = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      policyNumber: 'AC-2',
    });
    expect(edit.status).toBe(200);
    const after = termOf(await fresh());
    expect(after.policyNumber).toBe('AC-2');
    expect(after.coverages.map((c) => c.code)).toEqual(['bi']);
  });

  test('a car that is not on the term is a 400 and changes nothing', async () => {
    await put(termPath(), { coverages: [COVERAGES[0]] });
    const before = await fresh();
    const res = await put(termPath(), {
      coverages: [{ vehicleId: offTerm, code: 'collision', deductible: 500 }],
    });
    expect(res.status).toBe(400);
    expect(await fresh()).toEqual(before);
  });

  test('a coverage listed twice for one car is a 400; the same code on two cars and repeated other rows are fine', async () => {
    const twice = await put(termPath(), {
      coverages: [
        { vehicleId: carA, code: 'collision', deductible: 500 },
        { vehicleId: carA, code: 'collision', deductible: 250 },
      ],
    });
    expect(twice.status).toBe(400);
    const policyWide = await put(termPath(), { coverages: [COVERAGES[0], COVERAGES[0]] });
    expect(policyWide.status).toBe(400);
    const ok = await put(termPath(), {
      coverages: [
        { vehicleId: carA, code: 'collision', deductible: 500 },
        { vehicleId: carB, code: 'collision', deductible: 500 },
        COVERAGES[1],
        COVERAGES[2],
        { vehicleId: carA, code: 'other', label: 'Gap' },
        { vehicleId: carA, code: 'other', label: 'Gap' },
      ],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(termOf(await fresh()).coverages).toHaveLength(6);
  });

  test('amounts are stored in the owner’s minor units and a fraction the currency cannot hold is a 400', async () => {
    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })).status).toBe(200);
    const saved = await put(termPath(), {
      coverages: [{ vehicleId: carA, code: 'collision', deductible: 50000 }],
      discounts: [{ label: 'Safe driver', amount: 1200 }],
    });
    expect(saved.status).toBe(200);
    const stored = await ctx.sql.all<{ deductible: number }>(
      'SELECT deductible FROM insurance_coverages WHERE term_id = ?',
      [termId]
    );
    expect(stored.map((r) => Number(r.deductible))).toEqual([50000]);
    const before = await fresh();
    for (const body of [
      { coverages: [{ vehicleId: carA, code: 'collision', deductible: 10.5 }] },
      { coverages: [{ code: 'pd', limitAmount: 50000000.00001 }] },
      { discounts: [{ label: 'Safe driver', amount: 0.5 }] },
    ]) {
      expect((await put(termPath(), body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await fresh()).toEqual(before);

    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'BHD' })).status).toBe(200);
    const bhd = await put(termPath(), { discounts: [{ label: 'Safe driver', amount: 1.125 }] });
    expect(bhd.status).toBe(200);
    expect(strip(termOf(await fresh()).discounts ?? [])).toEqual([
      { label: 'Safe driver', amount: 1.125 },
    ]);
    expect(
      (await put(termPath(), { discounts: [{ label: 'Safe driver', amount: 1.1255 }] })).status
    ).toBe(400);
  });

  test('a term from another policy is a 404 and changes neither policy', async () => {
    const other = await createPolicy([offTerm]);
    const otherTerm = String(other.terms[0]?.id);
    const before = await fresh();
    const res = await put(`/api/v1/insurance/${policyId}/terms/${otherTerm}/details`, {
      coverages: [COVERAGES[0]],
    });
    expect(res.status).toBe(404);
    expect(await fresh()).toEqual(before);
    policyId = other.id;
    termId = otherTerm;
    expect(termOf(await fresh()).coverages).toEqual([]);
  });

  test('taking a car with coverages off the term is refused until its coverages go', async () => {
    await put(termPath(), {
      coverages: [{ vehicleId: carA, code: 'collision', deductible: 500 }],
    });
    const edit = (vehicleIds: string[]) =>
      ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
        vehicleCoverage: { vehicleIds },
      });
    expect((await edit([carB])).status).toBe(400);
    expect(termOf(await fresh()).vehicles).toHaveLength(2);
    expect((await edit([carA])).status).toBe(200);
    await put(termPath(), { coverages: [] });
    expect((await edit([carB])).status).toBe(200);
  });
});

describe('saving a policy’s phone numbers, portal link and drivers', () => {
  test('sent contacts are set, null clears, and the response matches a fresh read', async () => {
    const saved = await put(policyPath(), {
      claimsPhone: '555-0199',
      roadsidePhone: '555-0111',
      portalUrl: 'https://acme.example/login',
      drivers: [
        { name: 'Sam', relationship: 'self' },
        { name: 'Jo', excluded: true },
      ],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toEqual(await fresh());
    expect(saved.body.data).toMatchObject({
      claimsPhone: '555-0199',
      roadsidePhone: '555-0111',
      portalUrl: 'https://acme.example/login',
    });
    expect(
      saved.body.data.drivers?.map((d) => [d.name, d.relationship, d.excluded, d.position])
    ).toEqual([
      ['Sam', 'self', false, 0],
      ['Jo', null, true, 1],
    ]);

    const partial = await put(policyPath(), { roadsidePhone: null });
    expect(partial.status).toBe(200);
    expect(partial.body.data).toEqual(await fresh());
    expect(partial.body.data).toMatchObject({
      claimsPhone: '555-0199',
      roadsidePhone: null,
      portalUrl: 'https://acme.example/login',
    });
    expect(partial.body.data.drivers).toHaveLength(2);

    const replaced = await put(policyPath(), { portalUrl: null, drivers: [{ name: 'Alex' }] });
    expect(replaced.status).toBe(200);
    const after = await fresh();
    expect(after.portalUrl).toBeNull();
    expect(after.drivers?.map((d) => d.name)).toEqual(['Alex']);
  });

  test('a portal link that is not a web address is a 400', async () => {
    for (const portalUrl of ['javascript:alert(1)', 'not a url', 'ftp://acme.example']) {
      expect((await put(policyPath(), { portalUrl })).status, portalUrl).toBe(400);
    }
    expect((await fresh()).portalUrl).toBeNull();
  });
});

describe('only the policy owner saves details', () => {
  let invitee: Invitee;

  beforeEach(async () => {
    invitee = await createInvitee(ctx, 'details-invitee');
    await put(termPath(), {
      coverages: [
        COVERAGES[0],
        { vehicleId: carA, code: 'collision', deductible: 500 },
        { vehicleId: carB, code: 'collision', deductible: 750 },
      ],
      discounts: [{ label: 'Safe driver', amount: 40 }],
    });
    await put(policyPath(), {
      claimsPhone: '555-0199',
      roadsidePhone: '555-0111',
      portalUrl: 'https://acme.example',
      drivers: [{ name: 'Sam' }],
    });
  });

  test('a co-owner with insurance access gets 404 on both routes and nothing changes', async () => {
    await invitee.acceptShare(carA, 'co_owner');
    await overrideOn(ctx, carA, invitee, 'vehicle.insurance.write', 'allow');
    const before = await fresh();
    const term = await invitee.request('PUT', termPath(), { coverages: [] });
    const policy = await invitee.request('PUT', policyPath(), { drivers: [] });
    expect(term.status).toBe(404);
    expect(policy.status).toBe(404);
    expect(await fresh()).toEqual(before);
  });

  test('a stranger gets 404 on both routes', async () => {
    const before = await fresh();
    expect((await invitee.request('PUT', termPath(), { coverages: [] })).status).toBe(404);
    expect((await invitee.request('PUT', policyPath(), { drivers: [] })).status).toBe(404);
    expect(await fresh()).toEqual(before);
  });

  test('a shared member still sees the phones and this car’s coverages, never drivers, discounts or the portal link', async () => {
    await invitee.acceptShare(carA, 'co_owner');
    await overrideOn(ctx, carA, invitee, 'vehicle.insurance.read', 'allow');
    const res = await invitee.request('GET', `/api/v1/insurance/vehicles/${carA}/policies`);
    expect(res.status).toBe(200);
    const [policy] = (await json<DataEnvelope<Policy[]>>(res)).data;
    expect(policy).toMatchObject({ claimsPhone: '555-0199', roadsidePhone: '555-0111' });
    const text = JSON.stringify(policy);
    for (const hidden of ['drivers', 'discounts', 'portalUrl', 'Sam', 'Safe driver', carB]) {
      expect(text).not.toContain(hidden);
    }
    expect(policy?.terms[0]?.coverages.map((c) => [c.vehicleId, c.code])).toEqual([
      [null, 'bi'],
      [carA, 'collision'],
    ]);
  });
});

describe('round trips', () => {
  const traced = (path: string, body: unknown) =>
    traceRequest(() => sendSweepCall(ctx.app, ctx.cookie, 'PUT', path, { body }), false);

  test.if(ON_POSTGRES)('each details save takes at most 3 round trips on Postgres', async () => {
    const term = await traced(termPath(), {
      coverages: [COVERAGES[0], { vehicleId: carA, code: 'collision', deductible: 500 }],
      discounts: [{ label: 'Safe driver', amount: 40 }],
    });
    expect(term.status).toBe(200);
    expect(term.roundTrips).toBeLessThanOrEqual(3);
    const policy = await traced(policyPath(), {
      claimsPhone: '555-0199',
      drivers: [{ name: 'Sam' }],
    });
    expect(policy.status).toBe(200);
    expect(policy.roundTrips).toBeLessThanOrEqual(3);
  });
});
