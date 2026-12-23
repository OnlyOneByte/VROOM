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

interface Coverage {
  id: string;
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
  discounts: { id: string; label: string; amount: number | null }[];
}

interface Policy {
  id: string;
  claimsPhone: string | null;
  roadsidePhone: string | null;
  drivers: { id: string; name: string; relationship: string | null; excluded: boolean }[];
  terms: Term[];
}

let ctx: TestApp;
let car: string;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const TERM_DATES = { startDate: '2024-01-01T00:00:00.000Z', endDate: '2025-01-01T00:00:00.000Z' };

const COVERAGES = [
  { code: 'bi', limitPerPerson: 100000, limitPerAccident: 300000 },
  { code: 'collision', vehicleId: '', deductible: 500 },
  { code: 'rental', limitPerDay: 40, limitAmount: 1200, label: 'Rental car' },
];

function termBody(extra: Record<string, unknown> = {}) {
  return {
    ...TERM_DATES,
    vehicleCoverage: { vehicleIds: [car] },
    coverages: COVERAGES.map((c) => (c.vehicleId === '' ? { ...c, vehicleId: car } : c)),
    discounts: [
      { label: 'Multi-car', amount: 120.5 },
      { label: 'Paperless', amount: null },
    ],
    ...extra,
  };
}

async function createPolicy(body: Record<string, unknown>): Promise<Policy> {
  const res = await ctx.authed('POST', '/api/v1/insurance', body);
  const parsed = await json<DataEnvelope<Policy>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data;
}

async function readPolicy(policyId: string): Promise<Policy> {
  const res = await ctx.authed('GET', `/api/v1/insurance/${policyId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Policy>>(res)).data;
}

const fullPolicy = () =>
  createPolicy({
    company: 'Acme Mutual',
    claimsPhone: '800-555-0101',
    roadsidePhone: '800-555-0102',
    drivers: [
      { name: 'Sam Rivera' },
      { name: 'Alex Rivera', relationship: 'Spouse' },
      { name: 'Jo Rivera', relationship: 'Child', excluded: true },
    ],
    terms: [termBody()],
  });

const shape = (c: Coverage) => {
  const { id: _id, ...rest } = c;
  return rest;
};

const ownCoverages = (term: Term | undefined) =>
  (term?.coverages ?? [])
    .filter((c) => !c.fromBefore)
    .map(shape)
    .sort((a, b) => a.code.localeCompare(b.code));

describe('saving a policy with its details', () => {
  test('creating a policy stores phones, drivers in order, coverages and discounts', async () => {
    const created = await fullPolicy();
    const read = await readPolicy(created.id);

    expect(read.claimsPhone).toBe('800-555-0101');
    expect(read.roadsidePhone).toBe('800-555-0102');
    expect(
      read.drivers.map(({ name, relationship, excluded }) => [name, relationship, excluded])
    ).toEqual([
      ['Sam Rivera', null, false],
      ['Alex Rivera', 'Spouse', false],
      ['Jo Rivera', 'Child', true],
    ]);
    expect(ownCoverages(read.terms[0])).toEqual([
      {
        vehicleId: null,
        code: 'bi',
        label: null,
        limitPerPerson: 100000,
        limitPerAccident: 300000,
        limitAmount: null,
        limitPerDay: null,
        deductible: null,
        fromBefore: false,
      },
      {
        vehicleId: car,
        code: 'collision',
        label: null,
        limitPerPerson: null,
        limitPerAccident: null,
        limitAmount: null,
        limitPerDay: null,
        deductible: 500,
        fromBefore: false,
      },
      {
        vehicleId: null,
        code: 'rental',
        label: 'Rental car',
        limitPerPerson: null,
        limitPerAccident: null,
        limitAmount: 1200,
        limitPerDay: 40,
        deductible: null,
        fromBefore: false,
      },
    ]);
    expect(
      (read.terms[0]?.discounts ?? []).map(({ label, amount }) => ({ label, amount })).sort()
    ).toEqual(
      expect.arrayContaining([
        { label: 'Multi-car', amount: 120.5 },
        { label: 'Paperless', amount: null },
      ])
    );
    expect(created).toEqual(read);
  });

  test('a policy without the new fields saves none of them', async () => {
    const created = await createPolicy({
      company: 'Plain Mutual',
      terms: [{ ...TERM_DATES, vehicleCoverage: { vehicleIds: [car] } }],
    });
    expect(created.claimsPhone).toBeNull();
    expect(created.roadsidePhone).toBeNull();
    expect(created.drivers).toEqual([]);
    expect(created.terms[0]?.coverages).toEqual([]);
    expect(created.terms[0]?.discounts).toEqual([]);
  });

  test('adding a term saves its coverages and discounts', async () => {
    const policy = await fullPolicy();
    const res = await ctx.authed(
      'POST',
      `/api/v1/insurance/${policy.id}/terms`,
      termBody({
        startDate: '2025-01-01T00:00:00.000Z',
        endDate: '2026-01-01T00:00:00.000Z',
        coverages: [{ code: 'glass', deductible: 0 }],
        discounts: [{ label: 'Loyalty', amount: 30 }],
      })
    );
    const body = await json<DataEnvelope<Policy>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    const added = (await readPolicy(policy.id)).terms[0];
    expect(ownCoverages(added).map((c) => [c.code, c.deductible])).toEqual([['glass', 0]]);
    expect(added?.discounts.map((d) => [d.label, d.amount])).toEqual([['Loyalty', 30]]);
  });
});

describe('updating a policy', () => {
  test('null clears a phone, omitting keeps it, and drivers are replaced only when sent', async () => {
    const policy = await fullPolicy();
    const cleared = await ctx.authed('PUT', `/api/v1/insurance/${policy.id}`, {
      claimsPhone: null,
    });
    expect(cleared.status).toBe(200);
    let read = await readPolicy(policy.id);
    expect(read.claimsPhone).toBeNull();
    expect(read.roadsidePhone).toBe('800-555-0102');
    expect(read.drivers).toHaveLength(3);

    await ctx.authed('PUT', `/api/v1/insurance/${policy.id}`, {
      roadsidePhone: '800-555-0199',
      drivers: [{ name: 'Jo Rivera' }, { name: 'Sam Rivera', excluded: true }],
    });
    read = await readPolicy(policy.id);
    expect(read.roadsidePhone).toBe('800-555-0199');
    expect(read.drivers.map((d) => [d.name, d.excluded])).toEqual([
      ['Jo Rivera', false],
      ['Sam Rivera', true],
    ]);

    await ctx.authed('PUT', `/api/v1/insurance/${policy.id}`, { drivers: [] });
    expect((await readPolicy(policy.id)).drivers).toEqual([]);
  });
});

describe('updating a term', () => {
  const termUrl = (policy: Policy) =>
    `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id ?? ''}`;

  test('sent lists replace the term set, omitted lists stay, and a kept id stays', async () => {
    const policy = await fullPolicy();
    const bi = policy.terms[0]?.coverages.find((c) => c.code === 'bi');
    const res = await ctx.authed('PUT', termUrl(policy), {
      coverages: [
        { id: bi?.id, code: 'bi', limitPerPerson: 50000, limitPerAccident: 100000 },
        { code: 'pd', limitAmount: 50000 },
      ],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    let term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages.map((c) => c.code).sort()).toEqual(['bi', 'pd']);
    const keptBi = term?.coverages.find((c) => c.code === 'bi');
    expect(keptBi?.id).toBe(bi?.id ?? '');
    expect(keptBi?.limitPerPerson).toBe(50000);
    expect(term?.discounts).toHaveLength(2);

    await ctx.authed('PUT', termUrl(policy), { discounts: [], coverages: [] });
    term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages).toEqual([]);
    expect(term?.discounts).toEqual([]);
  });

  test('a carried-over coverage stays when the list is saved and cannot be edited through it', async () => {
    const policy = await createPolicy({
      company: 'Legacy Mutual',
      terms: [{ ...TERM_DATES, deductibleAmount: 500, vehicleCoverage: { vehicleIds: [car] } }],
    });
    const carried = policy.terms[0]?.coverages.find((c) => c.fromBefore);
    expect(carried).toBeDefined();

    const saved = await ctx.authed('PUT', termUrl(policy), { coverages: [{ code: 'pip' }] });
    expect(saved.status).toBe(200);
    const term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages.filter((c) => c.fromBefore).map((c) => c.id)).toEqual([
      carried?.id ?? '',
    ]);

    const refused = await ctx.authed('PUT', termUrl(policy), {
      coverages: [{ id: carried?.id, code: 'other', deductible: 900 }],
    });
    expect(refused.status).toBe(400);
  });

  test('removing a confirmed carried-over coverage keeps it removed after later writes', async () => {
    const policy = await createPolicy({
      company: 'Legacy Mutual',
      terms: [{ ...TERM_DATES, deductibleAmount: 500, vehicleCoverage: { vehicleIds: [car] } }],
    });
    await ctx.authed('POST', `/api/v1/insurance/${policy.id}/coverages/confirm`);

    const removed = await ctx.authed('PUT', termUrl(policy), { coverages: [] });
    expect(removed.status).toBe(200);
    await ctx.authed('PUT', termUrl(policy), { agentName: 'Pat Agent' });

    const term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages).toEqual([]);
    expect(term?.deductibleAmount).toBeNull();
  });

  test('a kept confirmed carried-over coverage keeps its legacy field', async () => {
    const policy = await createPolicy({
      company: 'Legacy Mutual',
      terms: [{ ...TERM_DATES, deductibleAmount: 500, vehicleCoverage: { vehicleIds: [car] } }],
    });
    const confirmed = await ctx.authed('POST', `/api/v1/insurance/${policy.id}/coverages/confirm`);
    const row = (await json<DataEnvelope<Policy>>(confirmed)).data.terms[0]?.coverages[0];

    const res = await ctx.authed('PUT', termUrl(policy), {
      coverages: [{ id: row?.id, code: 'other', label: row?.label, deductible: 500 }],
    });
    expect(res.status).toBe(200);
    const term = (await readPolicy(policy.id)).terms[0];
    expect(term?.deductibleAmount).toBe(500);
    expect(term?.coverages.map((c) => [c.id, c.fromBefore])).toEqual([[row?.id ?? '', false]]);
  });
});

describe('money in other currencies', () => {
  test.each([
    ['JPY', 50000, 1200],
    ['BHD', 250.125, 12.345],
  ])('%s amounts round-trip exactly', async (currency, deductible, discount) => {
    const set = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: currency });
    expect(set.status).toBe(200);
    const policy = await createPolicy({
      company: 'Abroad Mutual',
      terms: [
        {
          ...TERM_DATES,
          vehicleCoverage: { vehicleIds: [car] },
          coverages: [{ code: 'collision', deductible }],
          discounts: [{ label: 'Loyalty', amount: discount }],
        },
      ],
    });
    const term = (await readPolicy(policy.id)).terms[0];
    expect(term?.coverages[0]?.deductible).toBe(deductible);
    expect(term?.discounts[0]?.amount).toBe(discount);
  });

  test('an amount with more decimals than the currency allows is refused', async () => {
    await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Abroad Mutual',
      terms: [{ ...termBody(), coverages: [{ code: 'collision', deductible: 10.5 }] }],
    });
    expect(res.status).toBe(400);
  });
});

describe('invalid details are refused and nothing is saved', () => {
  const invalidTerms: [string, Record<string, unknown>][] = [
    ['an unknown coverage code', { coverages: [{ code: 'teleport' }] }],
    ['the same code twice', { coverages: [{ code: 'bi' }, { code: 'bi' }] }],
    ['a deductible over the cap', { coverages: [{ code: 'collision', deductible: 2_000_000 }] }],
    ['a negative limit', { coverages: [{ code: 'pd', limitAmount: -1 }] }],
    ['a discount without a label', { discounts: [{ label: '', amount: 5 }] }],
    ['a negative discount', { discounts: [{ label: 'Loyalty', amount: -5 }] }],
    ['a car the term does not cover', { coverages: [{ code: 'gap', vehicleId: 'other-car' }] }],
  ];

  test.each(invalidTerms)('creating a policy with %s', async (_name, extra) => {
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Bad Mutual',
      terms: [{ ...TERM_DATES, vehicleCoverage: { vehicleIds: [car] }, ...extra }],
    });
    expect(res.status).toBe(400);
    const list = await json<DataEnvelope<Policy[]>>(await ctx.authed('GET', '/api/v1/insurance'));
    expect(list.data).toEqual([]);
  });

  test.each(invalidTerms)('updating a term with %s', async (_name, extra) => {
    const policy = await fullPolicy();
    const before = await readPolicy(policy.id);
    const res = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id ?? ''}`,
      extra
    );
    expect(res.status).toBe(400);
    expect(await readPolicy(policy.id)).toEqual(before);
  });

  test('a coverage id from another term is refused', async () => {
    const first = await fullPolicy();
    const second = await createPolicy({
      company: 'Second Mutual',
      terms: [
        {
          startDate: '2026-01-01T00:00:00.000Z',
          endDate: '2027-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: [car] },
        },
      ],
    });
    const foreign = first.terms[0]?.coverages[0]?.id;
    const res = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${second.id}/terms/${second.terms[0]?.id ?? ''}`,
      { coverages: [{ id: foreign, code: 'bi' }] }
    );
    expect(res.status).toBe(400);
    expect((await readPolicy(first.id)).terms[0]?.coverages).toHaveLength(3);
  });

  test.each([
    ['a phone number that is too long', { claimsPhone: '1'.repeat(31) }],
    ['a driver without a name', { drivers: [{ name: '' }] }],
    ['a driver name that is too long', { drivers: [{ name: 'x'.repeat(101) }] }],
  ])('updating a policy with %s', async (_name, body) => {
    const policy = await fullPolicy();
    const before = await readPolicy(policy.id);
    const res = await ctx.authed('PUT', `/api/v1/insurance/${policy.id}`, body);
    expect(res.status).toBe(400);
    expect(await readPolicy(policy.id)).toEqual(before);
  });
});

describe('only the policy owner saves details', () => {
  test('a co-owner of the car and a stranger get 404 and nothing changes', async () => {
    const policy = await fullPolicy();
    const before = await readPolicy(policy.id);
    const coOwner = await createInvitee(ctx, 'details-co-owner');
    await coOwner.acceptShare(car, 'co_owner');
    const stranger = await createInvitee(ctx, 'details-stranger');

    for (const who of [coOwner, stranger]) {
      const policyRes = await who.request('PUT', `/api/v1/insurance/${policy.id}`, {
        claimsPhone: '000',
        drivers: [{ name: 'Intruder' }],
      });
      expect(policyRes.status).toBe(404);
      const termRes = await who.request(
        'PUT',
        `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id ?? ''}`,
        { coverages: [], discounts: [] }
      );
      expect(termRes.status).toBe(404);
    }
    expect(await readPolicy(policy.id)).toEqual(before);
  });
});
