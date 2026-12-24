import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { CONFIG } from '../../../config';
import { ConflictError, NotFoundError } from '../../../errors';
import { ROUTE_PERMISSIONS } from '../../../permissions/route-map';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';
import { termDetailLocks } from '../details-guard';
import * as detailsWrite from '../details-write';
import { readPolicies } from '../policy-reads';
import type { FullPolicy, FullTerm } from '../read';
import { syncStructuredInsurance } from '../structured-sync';

const { replacePolicyDetails, replaceTermDetails } = detailsWrite;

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
  policyNumber: string | null;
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
    const discount = (d: Term['discounts'][number]) => [d.label, d.amount];
    expect(term?.discounts.map(discount)).toEqual(first.terms[0]?.discounts.map(discount));
    expect(term?.discounts).toHaveLength(1);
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

const ownerLoad = async (policyId: string, termId?: string) => {
  const { policies, scaleOf, currencyOf } = await readPolicies({ policyId });
  const policy = policies[0] as FullPolicy;
  const term = policy.terms.find((t) => t.id === (termId ?? policy.terms[0]?.id)) as FullTerm;
  return {
    policy,
    term,
    scale: scaleOf(policy.userId),
    currency: currencyOf(policy.userId),
  };
};

describe('both saves are owner-only insurance writes', () => {
  test('the route map lists both saves as insurance writes', () => {
    expect(ROUTE_PERMISSIONS['PUT /api/v1/insurance/:id/terms/:termId/details']).toBe(
      'vehicle.insurance.write'
    );
    expect(ROUTE_PERMISSIONS['PUT /api/v1/insurance/:id/details']).toBe('vehicle.insurance.write');
  });

  test('the owner gets 200 from both saves', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const term = await ctx.authed('PUT', termPath(policy), { discounts: [] });
    expect(term.status).toBe(200);
    const details = await ctx.authed('PUT', `/api/v1/insurance/${policy.id}/details`, {
      drivers: [],
    });
    expect(details.status).toBe(200);
  });
});

describe('a term covering an archived car', () => {
  test('refuses a coverage save with a conflict and leaves the term as it was', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const before = await readPolicy(policy.id);
    const archived = await ctx.authed('PUT', `/api/v1/vehicles/${camry}/archive`, {});
    expect(archived.status).toBe(200);

    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 500 }],
      discounts: [{ label: 'Paperless' }],
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('archived');
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });

  test('a car archived after the load, with the same cars on the term, is a conflict', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const kept = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 500 }],
      discounts: [{ label: 'Paperless', amount: 10 }],
    });
    expect(kept.status).toBe(200);
    const loaded = await ownerLoad(policy.id);
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${camry}/archive`, {})).status).toBe(200);
    const before = await readPolicy(policy.id);

    const save = replaceTermDetails(loaded, {
      coverages: [{ vehicleId: null, code: 'bi', limitPerPerson: 50000 }],
      discounts: [],
    });
    await expect(save).rejects.toBeInstanceOf(ConflictError);
    await expect(save).rejects.toThrow('archived');
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });
});

describe('the save rechecks what it was loaded with', () => {
  const collision = (vehicleId: string) => ({
    coverages: [{ vehicleId, code: 'collision' as const, deductible: 50000 }],
  });

  test('a currency change after the load saves nothing', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const loaded = await ownerLoad(policy.id);
    const before = await readPolicy(policy.id);
    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'EUR' })).status).toBe(200);

    const save = replaceTermDetails(loaded, collision(camry));
    await expect(save).rejects.toBeInstanceOf(ConflictError);
    await expect(save).rejects.toThrow('currency changed');
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });

  test('a car taken off the term after the load gets no coverage', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    const loaded = await ownerLoad(policy.id);
    const removed = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id}`,
      { vehicleCoverage: { vehicleIds: [camry] } }
    );
    expect(removed.status).toBe(200);
    const before = await readPolicy(policy.id);

    await expect(replaceTermDetails(loaded, collision(civic))).rejects.toBeInstanceOf(
      ConflictError
    );
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });

  test('a car that changed owners after the load is not written', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const loaded = await ownerLoad(policy.id);
    const before = await readPolicy(policy.id);
    const buyer = await createInvitee(ctx, 'details-buyer');
    await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [buyer.id, camry]);

    await expect(replaceTermDetails(loaded, collision(camry))).rejects.toBeInstanceOf(
      ConflictError
    );
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });

  test('a policy deleted after the load is a 404 for both saves', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const loaded = await ownerLoad(policy.id);
    expect((await ctx.authed('DELETE', `/api/v1/insurance/${policy.id}`)).status).toBe(200);

    await expect(replaceTermDetails(loaded, collision(camry))).rejects.toBeInstanceOf(
      NotFoundError
    );
    await expect(
      replacePolicyDetails(loaded, { drivers: [{ name: 'Sam' }] })
    ).rejects.toBeInstanceOf(NotFoundError);
    const drivers = await ctx.sql.all(
      'SELECT id FROM insurance_policy_drivers WHERE policy_id = ?',
      [policy.id]
    );
    expect(drivers).toEqual([]);
  });

  test('locks the preferences, then the cars in id order, then the policy, then the term', () => {
    const pg = new PgDialect();
    const target = {
      policy: { id: 'pol-1', userId: 'owner-1' },
      term: { id: 'term-1', vehicles: [{ vehicleId: 'car-b' }, { vehicleId: 'car-a' }] },
    } as unknown as Parameters<typeof termDetailLocks>[0];
    const order = termDetailLocks(target, { coverages: [] }).map(({ strength, rows }) => {
      const query = pg.sqlToQuery(rows);
      return [strength, query.sql.match(/from "(\w+)"/)?.[1], query.params[0]];
    });
    expect(order).toEqual([
      ['key share', 'user_preferences', 'owner-1'],
      ['share', 'vehicles', 'car-a'],
      ['share', 'vehicles', 'car-b'],
      ['key share', 'insurance_policies', 'pol-1'],
      ['update', 'insurance_terms', 'term-1'],
    ]);
  });
});

describe('the carried-over rows stay gone after a save to another term', () => {
  const secondTerm = {
    startDate: '2025-01-01T00:00:00.000Z',
    endDate: '2026-01-01T00:00:00.000Z',
    deductibleAmount: 750,
  };

  const firstTermRows = async (policyId: string, termId: string) => {
    const term = (await readPolicy(policyId)).terms.find((t) => t.id === termId);
    return {
      legacy: [term?.deductibleAmount, term?.coverageLimit],
      fromBefore: term?.coverages.filter((c) => c.fromBefore) ?? [],
      codes: term?.coverages.map((c) => c.code),
    };
  };

  test('editing or adding another term keeps the saved term as it was saved', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const first = policy.terms[0]?.id as string;
    const added = await ctx.authed('POST', `/api/v1/insurance/${policy.id}/terms`, {
      ...secondTerm,
      vehicleCoverage: { vehicleIds: [camry] },
    });
    expect(added.status).toBe(201);
    const second = (await json<DataEnvelope<Policy>>(added)).data.terms.find(
      (t) => t.id !== first
    )?.id;
    const saved = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 250 }],
    });
    expect(saved.status).toBe(200);

    const asSaved = { legacy: [null, null], fromBefore: [], codes: ['collision'] };

    const edit = await ctx.authed('PUT', `/api/v1/insurance/${policy.id}/terms/${second}`, {
      policyNumber: 'HM-2',
    });
    expect(edit.status).toBe(200);
    expect(await firstTermRows(policy.id, first)).toEqual(asSaved);
    const third = await ctx.authed('POST', `/api/v1/insurance/${policy.id}/terms`, {
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2027-01-01T00:00:00.000Z',
      coverageLimit: 50000,
      vehicleCoverage: { vehicleIds: [camry] },
    });
    expect(third.status).toBe(201);
    expect(await firstTermRows(policy.id, first)).toEqual(asSaved);
  });

  test('a resync from a snapshot taken before the save does not bring them back', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const first = policy.terms[0]?.id as string;
    const stale = (await ownerLoad(policy.id)).policy;
    const saved = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 250 }],
    });
    expect(saved.status).toBe(200);

    await syncStructuredInsurance(stale);

    expect(await firstTermRows(policy.id, first)).toEqual({
      legacy: [null, null],
      fromBefore: [],
      codes: ['collision'],
    });
  });
});

const detailsPath = (policy: Policy) => `/api/v1/insurance/${policy.id}/details`;

const listed = (term: Term | undefined) => ({
  coverages: term?.coverages.map((c) => [c.vehicleId, c.code, c.deductible, c.limitPerPerson]),
  discounts: term?.discounts.map((d) => [d.label, d.amount]),
});

describe('a list that is sent replaces, an omitted one stays, an empty one clears', () => {
  test('on a term with coverages and discounts already saved', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const put = async (body: unknown) => {
      expect((await ctx.authed('PUT', termPath(policy), body)).status).toBe(200);
      return listed((await readPolicy(policy.id)).terms[0]);
    };
    await put({
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 500 }],
      discounts: [{ label: 'Multi-car', amount: 40 }],
    });

    expect(
      await put({ coverages: [{ vehicleId: null, code: 'bi', limitPerPerson: 50000 }] })
    ).toEqual({ coverages: [[null, 'bi', null, 50000]], discounts: [['Multi-car', 40]] });
    expect(await put({ discounts: [{ label: 'Paperless', amount: 15 }] })).toEqual({
      coverages: [[null, 'bi', null, 50000]],
      discounts: [['Paperless', 15]],
    });
    expect(await put({ coverages: [] })).toEqual({
      coverages: [],
      discounts: [['Paperless', 15]],
    });
    expect(await put({ discounts: [] })).toEqual({ coverages: [], discounts: [] });
  });

  test('on a policy with phone numbers and drivers already saved', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const put = async (body: unknown) => {
      expect((await ctx.authed('PUT', detailsPath(policy), body)).status).toBe(200);
      const saved = await readPolicy(policy.id);
      return {
        phones: [saved.claimsPhone, saved.roadsidePhone, saved.portalUrl],
        drivers: saved.drivers.map((d) => [d.name, d.position]),
      };
    };
    await put({
      claimsPhone: '1-800-555-0142',
      roadsidePhone: '1-800-555-0143',
      portalUrl: 'https://example.com/policy',
      drivers: [{ name: 'Sam' }, { name: 'Alex' }],
    });

    expect(await put({ claimsPhone: '1-800-555-0199' })).toEqual({
      phones: ['1-800-555-0199', '1-800-555-0143', 'https://example.com/policy'],
      drivers: [
        ['Sam', 0],
        ['Alex', 1],
      ],
    });
    expect(await put({ drivers: [{ name: 'Jo' }] })).toEqual({
      phones: ['1-800-555-0199', '1-800-555-0143', 'https://example.com/policy'],
      drivers: [['Jo', 0]],
    });
    expect(await put({ drivers: [] })).toEqual({
      phones: ['1-800-555-0199', '1-800-555-0143', 'https://example.com/policy'],
      drivers: [],
    });
  });
});

describe('an amount the currency cannot hold refuses the whole save', () => {
  const saved = {
    coverages: [{ vehicleId: null, code: 'bi', limitPerPerson: 50000 }],
    discounts: [{ label: 'Multi-car', amount: 40 }],
  };

  test('a limit with more decimals than any currency has is a 400, not a rounded save', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    expect((await ctx.authed('PUT', termPath(policy), saved)).status).toBe(200);
    const before = listed((await readPolicy(policy.id)).terms[0]);

    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: null, code: 'bi', limitPerPerson: 99999999.99999 }],
      discounts: [{ label: 'Paperless', amount: 10 }],
    });
    expect(res.status).toBe(400);
    expect(listed((await readPolicy(policy.id)).terms[0])).toEqual(before);
  });

  test('a fractional yen discount is a 400 that leaves both lists as they were', async () => {
    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })).status).toBe(200);
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    expect((await ctx.authed('PUT', termPath(policy), saved)).status).toBe(200);
    const before = listed((await readPolicy(policy.id)).terms[0]);

    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 50000 }],
      discounts: [{ label: 'Multi-car', amount: 40.5 }],
    });
    expect(res.status).toBe(400);
    expect(listed((await readPolicy(policy.id)).terms[0])).toEqual(before);
  });
});

describe('a policy whose cars are all archived', () => {
  test('refuses a phone or driver save, and allows it while one car is still active', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const lone = await seedPolicy([camry]);
    const shared = await seedPolicy([camry, civic]);
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${camry}/archive`, {})).status).toBe(200);
    const before = await readPolicy(lone.id);
    const body = { roadsidePhone: '1-800-555-0100', drivers: [{ name: 'Sam' }] };

    const refused = await ctx.authed('PUT', detailsPath(lone), body);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('archived');
    expect(await readPolicy(lone.id)).toEqual(before);

    expect((await ctx.authed('PUT', detailsPath(shared), body)).status).toBe(200);
  });

  test('refuses a save with every field omitted', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const lone = await seedPolicy([camry]);
    const shared = await seedPolicy([camry, civic]);
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${camry}/archive`, {})).status).toBe(200);

    const refused = await ctx.authed('PUT', detailsPath(lone), {});
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('archived');

    const allowed = await ctx.authed('PUT', detailsPath(shared), {});
    expect(allowed.status).toBe(200);
    expect((await json<DataEnvelope<Policy>>(allowed)).data).toEqual(await readPolicy(shared.id));
  });
});

describe('a missing policy and another account’s policy look the same', () => {
  const config = CONFIG as { env: string };
  const testEnv = config.env;
  afterEach(() => {
    config.env = testEnv;
  });

  test.each(['test', 'development'])(
    'both saves answer 404 with the same body in %s',
    async (env) => {
      config.env = env;
      const policy = await seedPolicy([await seedVehicle(ctx)]);
      const stranger = await createInvitee(ctx, 'details-stranger');
      const missing = { ...policy, id: 'no-such-policy' };
      const answer = async (path: string, body: unknown) => {
        const res = await stranger.request('PUT', path, body);
        return { status: res.status, body: await json<{ error: { stack?: string } }>(res) };
      };
      const termBody = { discounts: [{ label: 'Paperless' }] };
      const policyBody = { drivers: [{ name: 'Mallory' }] };

      const foreignTerm = await answer(termPath(policy), termBody);
      expect(foreignTerm.status).toBe(404);
      expect(foreignTerm.body.error.stack !== undefined).toBe(env === 'development');
      expect(foreignTerm).toEqual(await answer(termPath(missing), termBody));
      const foreignPolicy = await answer(detailsPath(policy), policyBody);
      expect(foreignPolicy.status).toBe(404);
      expect(foreignPolicy).toEqual(await answer(detailsPath(missing), policyBody));
      expect(await readPolicy(policy.id)).toMatchObject({ drivers: [] });
    }
  );
});

describe('the saved policy in the response is the one now stored', () => {
  test('a phone save loaded before a driver save returns those drivers', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const stale = await ownerLoad(policy.id);
    const drivers = await ctx.authed('PUT', detailsPath(policy), { drivers: [{ name: 'Ann' }] });
    expect(drivers.status).toBe(200);

    const { policy: saved } = await replacePolicyDetails(stale, {
      roadsidePhone: '1-800-555-0100',
    });
    expect(saved.drivers.map((d) => d.name)).toEqual(['Ann']);
    expect(saved.roadsidePhone).toBe('1-800-555-0100');
    expect((await readPolicy(policy.id)).drivers.map((d) => d.name)).toEqual(['Ann']);
  });

  test('a coverage save loaded before a discount save returns those discounts', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const stale = await ownerLoad(policy.id);
    const discounts = await ctx.authed('PUT', termPath(policy), {
      discounts: [{ label: 'Paperless', amount: 15 }],
    });
    expect(discounts.status).toBe(200);

    const saved = await replaceTermDetails(stale, {
      coverages: [{ vehicleId: camry, code: 'collision', deductible: 50000 }],
    });
    const term = saved.terms[0];
    expect(term?.discounts.map((d) => [d.label, d.amount])).toEqual([['Paperless', 1500]]);
    expect(term?.coverages.map((c) => [c.code, c.deductible])).toEqual([['collision', 5000]]);
  });

  test('a phone save whose currency changes after the load answers like a fresh read', async () => {
    const camry = await seedVehicle(ctx);
    const policy = await seedPolicy([camry]);
    const discount = await ctx.authed('PUT', termPath(policy), {
      discounts: [{ label: 'Paperless', amount: 15 }],
    });
    expect(discount.status).toBe(200);
    const write = detailsWrite.replacePolicyDetails;
    let changedBetween = 0;
    const moveCurrency: typeof write = async (loaded, input, db) => {
      expect(loaded.scale).toBe(100);
      const moved = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
      expect(moved.status).toBe(200);
      changedBetween += 1;
      return write(loaded, input, db);
    };
    const spy = spyOn(detailsWrite, 'replacePolicyDetails').mockImplementation(moveCurrency);
    let res: Response;
    try {
      res = await ctx.authed('PUT', detailsPath(policy), { roadsidePhone: '1-800-555-0100' });
    } finally {
      spy.mockRestore();
    }
    expect(changedBetween).toBe(1);
    expect(res.status).toBe(200);
    const answered = (await json<DataEnvelope<Policy>>(res)).data;
    const fresh = await readPolicy(policy.id);
    expect(fresh.terms[0]?.deductibleAmount).toBe(500);
    expect(answered.terms[0]?.deductibleAmount).toBe(500);
    expect(answered).toEqual(fresh);
  });
});

describe('the cars on a term changed after the load', () => {
  test('a car added since then refuses the save with a conflict and writes nothing', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry]);
    const loaded = await ownerLoad(policy.id);
    const added = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id}`,
      { vehicleCoverage: { vehicleIds: [camry, civic] } }
    );
    expect(added.status).toBe(200);
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${civic}/archive`, {})).status).toBe(200);
    const before = await readPolicy(policy.id);

    const save = replaceTermDetails(loaded, {
      coverages: [{ vehicleId: null, code: 'bi', limitPerPerson: 50000 }],
    });
    await expect(save).rejects.toBeInstanceOf(ConflictError);
    await expect(save).rejects.toThrow('cars on this policy changed');
    expect((await readPolicy(policy.id)).terms).toEqual(before.terms);
  });
});

describe('taking a car off a term', () => {
  const termEditPath = (policy: Policy) =>
    `/api/v1/insurance/${policy.id}/terms/${policy.terms[0]?.id}`;
  const keepOnly = (vehicleId: string) => ({ vehicleCoverage: { vehicleIds: [vehicleId] } });

  test('a car with coverage saved on the term is a 409 that writes nothing', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    const saved = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: null, code: 'bi', limitPerPerson: 50000 },
        { vehicleId: camry, code: 'collision', deductible: 500 },
        { vehicleId: civic, code: 'collision', deductible: 1000 },
      ],
    });
    expect(saved.status).toBe(200);
    const before = await readPolicy(policy.id);

    const removed = await ctx.authed('PUT', termEditPath(policy), {
      ...keepOnly(camry),
      policyNumber: 'EDITED-1',
    });
    expect(removed.status).toBe(409);
    expect(await removed.text()).toContain("Remove this car's coverages first");
    const after = await readPolicy(policy.id);
    expect(after).toEqual(before);
    expect(after.terms[0]?.policyNumber).toBe(null);
    expect(listed(after.terms[0]).coverages).toEqual([
      [null, 'bi', null, 50000],
      [camry, 'collision', 500, null],
      [civic, 'collision', 1000, null],
    ]);
  });

  test('a car whose term has only term-wide or other cars’ coverage comes off', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    const kept = [
      [null, 'bi', null, 50000],
      [camry, 'collision', 500, null],
    ];
    const saved = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: null, code: 'bi', limitPerPerson: 50000 },
        { vehicleId: camry, code: 'collision', deductible: 500 },
      ],
    });
    expect(saved.status).toBe(200);

    const removed = await ctx.authed('PUT', termEditPath(policy), keepOnly(camry));
    expect(removed.status).toBe(200);
    const after = await readPolicy(policy.id);
    expect(listed(after.terms[0]).coverages).toEqual(kept);
    const cars = await ctx.sql.all(
      'SELECT vehicle_id FROM insurance_term_vehicles WHERE term_id = ?',
      [policy.terms[0]?.id]
    );
    expect(cars).toEqual([{ vehicle_id: camry }]);
  });

  test.skipIf(!ON_POSTGRES)(
    'a covered car deleted right after the guarded unlink still leaves only the kept car',
    async () => {
      const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
      const policy = await seedPolicy([camry, civic]);
      const saved = await ctx.authed('PUT', termPath(policy), {
        coverages: [{ vehicleId: civic, code: 'collision', deductible: 1000 }],
      });
      expect(saved.status).toBe(200);
      try {
        await ctx.sql.run(
          `create function delete_civic_after_unlink() returns trigger language plpgsql as $$
           begin delete from vehicles where id = '${civic}'; return null; end $$`
        );
        await ctx.sql.run(
          `create trigger delete_civic_after_unlink after delete on insurance_term_vehicles
           for each statement execute function delete_civic_after_unlink()`
        );

        const removed = await ctx.authed('PUT', termEditPath(policy), keepOnly(camry));
        expect(removed.status).toBe(200);
        const cars = await ctx.sql.all(
          'SELECT vehicle_id FROM insurance_term_vehicles WHERE term_id = ?',
          [policy.terms[0]?.id]
        );
        expect(cars).toEqual([{ vehicle_id: camry }]);
        expect(listed((await readPolicy(policy.id)).terms[0]).coverages).toEqual([]);
      } finally {
        await ctx.sql.run(
          'drop trigger if exists delete_civic_after_unlink on insurance_term_vehicles'
        );
        await ctx.sql.run('drop function if exists delete_civic_after_unlink()');
      }
    }
  );

  test('a car taken off first cannot get coverage on the term afterwards', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    expect((await ctx.authed('PUT', termEditPath(policy), keepOnly(camry))).status).toBe(200);
    const before = await readPolicy(policy.id);

    const save = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: civic, code: 'collision', deductible: 1000 }],
    });
    expect(save.status).toBe(400);
    expect(await save.text()).toContain('not on this term');
    expect(await readPolicy(policy.id)).toEqual(before);
  });
});

describe('handing over a car with coverage saved on its term', () => {
  test('its coverage leaves the term and the backup restores into a clean account', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry, civic]);
    const saved = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: null, code: 'bi', limitPerPerson: 50000 },
        { vehicleId: camry, code: 'collision', deductible: 500 },
        { vehicleId: civic, code: 'collision', deductible: 1000 },
      ],
    });
    expect(saved.status).toBe(200);
    const buyer = await createInvitee(ctx, 'details-handover');
    await shareCar(ctx, camry, buyer, 'editor');
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: camry,
      toUserId: buyer.id,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const { id: transferId } = (await json<DataEnvelope<{ id: string }>>(offer)).data;
    const accept = await buyer.request('POST', `/api/v1/transfers/${transferId}/accept`);
    expect(accept.status, await accept.clone().text()).toBe(200);
    const kept = [
      [null, 'bi', null, 50000],
      [civic, 'collision', 1000, null],
    ];
    expect(listed((await readPolicy(policy.id)).terms[0]).coverages).toEqual(kept);
    expect(
      await ctx.sql.all('SELECT id FROM insurance_coverages WHERE vehicle_id = ?', [camry])
    ).toEqual([]);

    const zip = await backupService.exportAsZip(ctx.user.id);
    ctx.close();
    ctx = await createTestApp();
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const restored = await readPolicy(policy.id);
    expect(listed(restored.terms[0]).coverages).toEqual(kept);
  });
});
