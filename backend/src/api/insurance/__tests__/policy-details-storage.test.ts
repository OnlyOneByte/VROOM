import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';
import * as detailsWrite from '../details-write';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Policy {
  id: string;
  claimsPhone: string | null;
  roadsidePhone: string | null;
  terms: {
    id: string;
    coverages: { id: string; vehicleId: string | null; code: string; label: string | null }[];
    discounts: { id: string; label: string }[];
  }[];
  drivers: { name: string; relationship: string | null }[];
}

async function seedPolicy(vehicleIds: string[]): Promise<Policy> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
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
const detailsPath = (policy: Policy) => `/api/v1/insurance/${policy.id}/details`;

const termBodies = (text: string) => [
  { discounts: [{ label: text }] },
  { coverages: [{ vehicleId: null, code: 'other', label: text }] },
];

const policyBodies = (text: string) => [
  { drivers: [{ name: text }] },
  { drivers: [{ name: 'Sam', relationship: text }] },
  { claimsPhone: text },
  { roadsidePhone: text },
];

describe('text a backup would read back as empty', () => {
  test.each(['null', 'NULL', 'undefined', ' NULL '])(
    'both saves refuse %p and store nothing',
    async (text) => {
      const policy = await seedPolicy([await seedVehicle(ctx)]);
      for (const body of termBodies(text)) {
        const res = await ctx.authed('PUT', termPath(policy), body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      for (const body of policyBodies(text)) {
        const res = await ctx.authed('PUT', detailsPath(policy), body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      const stored = await readPolicy(policy.id);
      expect(stored).toMatchObject({ claimsPhone: null, roadsidePhone: null, drivers: [] });
      expect(stored.terms[0]).toMatchObject({ coverages: [], discounts: [] });
    }
  );

  test('text close to those words is saved and survives a backup restored into a clean account', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const term = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: null, code: 'other', label: 'Null' }],
      discounts: [{ label: 'nullable' }],
    });
    expect(term.status).toBe(200);
    const details = await ctx.authed('PUT', detailsPath(policy), {
      claimsPhone: 'none',
      drivers: [{ name: 'Undefined', relationship: 'NULLS' }],
    });
    expect(details.status).toBe(200);

    const zip = await backupService.exportAsZip(ctx.user.id);
    ctx.close();
    ctx = await createTestApp();
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const restored = await readPolicy(policy.id);
    expect(restored).toMatchObject({
      claimsPhone: 'none',
      drivers: [{ name: 'Undefined', relationship: 'NULLS' }],
    });
    expect(restored.terms[0]?.coverages.map((c) => c.label)).toEqual(['Null']);
    expect(restored.terms[0]?.discounts.map((d) => d.label)).toEqual(['nullable']);
  });
});

const NUL = String.fromCharCode(0);
const LONE_HIGH = String.fromCharCode(0xd83d);
const LONE_LOW = String.fromCharCode(0xde00);

describe('text Postgres cannot store', () => {
  test.each([
    ['a NUL byte', `Sam${NUL}Jones`],
    ['an unpaired high surrogate', `Sam${LONE_HIGH}Jones`],
    ['an unpaired low surrogate', `${LONE_LOW}Sam`],
  ])('both saves refuse %s and store nothing', async (_kind, text) => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    for (const body of termBodies(text)) {
      const res = await ctx.authed('PUT', termPath(policy), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [...policyBodies(text), { portalUrl: `https://example.com/${text}` }]) {
      const res = await ctx.authed('PUT', detailsPath(policy), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const stored = await readPolicy(policy.id);
    expect(stored).toMatchObject({ claimsPhone: null, roadsidePhone: null, drivers: [] });
    expect(stored.terms[0]).toMatchObject({ coverages: [], discounts: [] });
  });

  test('a paired surrogate is saved and survives a backup restored into a clean account', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const label = `Safe driver ${LONE_HIGH}${LONE_LOW}`;
    const res = await ctx.authed('PUT', termPath(policy), { discounts: [{ label }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const zip = await backupService.exportAsZip(ctx.user.id);
    ctx.close();
    ctx = await createTestApp();
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const restored = await readPolicy(policy.id);
    expect(restored.terms[0]?.discounts.map((d) => d.label)).toEqual([label]);
  });
});

describe('discounts a save keeps unchanged', () => {
  const discountsOf = async (policy: Policy) =>
    (await readPolicy(policy.id)).terms[0]?.discounts ?? [];

  test('keep their ids, and Merge-restoring an earlier backup does not duplicate them', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const body = { discounts: [{ label: 'Paperless', amount: 10 }, { label: 'Autopay' }] };
    expect((await ctx.authed('PUT', termPath(policy), body)).status).toBe(200);
    const first = await discountsOf(policy);
    const zip = await backupService.exportAsZip(ctx.user.id);

    expect((await ctx.authed('PUT', termPath(policy), body)).status).toBe(200);
    const second = await discountsOf(policy);
    expect(second.map((d) => d.id).sort()).toEqual(first.map((d) => d.id).sort());

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const merged = await discountsOf(policy);
    expect(merged.map((d) => d.label).sort()).toEqual(['Autopay', 'Paperless']);
    expect(merged.map((d) => d.id).sort()).toEqual(first.map((d) => d.id).sort());
  });

  test('a discount sent with its id keeps it when edited, and a new one gets a fresh id', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    const saved = await ctx.authed('PUT', termPath(policy), {
      discounts: [{ label: 'Paperless' }, { label: 'Autopay' }],
    });
    expect(saved.status).toBe(200);
    const [paperless, autopay] = await discountsOf(policy);
    const res = await ctx.authed('PUT', termPath(policy), {
      discounts: [
        { id: paperless?.id, label: 'Paperless billing', amount: 5 },
        { label: 'Autopay' },
        { label: 'Multi-car' },
      ],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await discountsOf(policy);
    const byLabel = Object.fromEntries(after.map((d) => [d.label, d.id]));
    expect(byLabel['Paperless billing']).toBe(String(paperless?.id));
    expect(byLabel.Autopay).toBe(String(autopay?.id));
    expect([paperless?.id, autopay?.id]).not.toContain(byLabel['Multi-car']);
    expect(after).toHaveLength(3);
  });

  test('an id from another term is not taken over', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry]);
    const other = await seedPolicy([civic]);
    expect(
      (await ctx.authed('PUT', termPath(other), { discounts: [{ label: 'Elsewhere' }] })).status
    ).toBe(200);
    const [foreign] = await discountsOf(other);
    const res = await ctx.authed('PUT', termPath(policy), {
      discounts: [{ id: foreign?.id, label: 'Paperless' }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const [own] = await discountsOf(policy);
    expect(own?.id).not.toBe(String(foreign?.id));
    expect(await discountsOf(other)).toMatchObject([{ id: foreign?.id, label: 'Elsewhere' }]);
  });
});

describe('saved coverage and discount rows get their own ids', () => {
  test('a row on another term holding an id the save could pick does not block it', async () => {
    const [camry, civic] = [await seedVehicle(ctx), await seedVehicle(ctx, { model: 'Civic' })];
    const policy = await seedPolicy([camry]);
    const other = await seedPolicy([civic]);
    const termId = String(policy.terms[0]?.id);
    const otherTermId = String(other.terms[0]?.id);
    await ctx.sql.run(
      "INSERT INTO insurance_coverages (id, term_id, code) VALUES (?, ?, 'bi'), (?, ?, 'pd')",
      [`cov-${termId}-000`, otherTermId, `cov-${termId}-001`, otherTermId]
    );
    await ctx.sql.run(
      "INSERT INTO insurance_term_discounts (id, term_id, label) VALUES (?, ?, 'Elsewhere')",
      [`disc-${termId}-000`, otherTermId]
    );

    const res = await ctx.authed('PUT', termPath(policy), {
      coverages: [
        { vehicleId: camry, code: 'collision' },
        { vehicleId: null, code: 'bi' },
      ],
      discounts: [{ label: 'Paperless' }, { label: 'Autopay' }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const saved = (await readPolicy(policy.id)).terms[0];
    expect(saved?.coverages.map((c) => [c.vehicleId, c.code])).toEqual([
      [camry, 'collision'],
      [null, 'bi'],
    ]);
    expect(saved?.discounts.map((d) => d.label)).toEqual(['Paperless', 'Autopay']);
    const untouched = (await readPolicy(other.id)).terms[0];
    expect(untouched?.coverages.map((c) => c.id).sort()).toEqual([
      `cov-${termId}-000`,
      `cov-${termId}-001`,
    ]);
    expect(untouched?.discounts.map((d) => d.label)).toEqual(['Elsewhere']);

    const again = await ctx.authed('PUT', termPath(policy), {
      coverages: [{ vehicleId: camry, code: 'collision' }],
    });
    expect(again.status).toBe(200);
    const ids = (await readPolicy(policy.id)).terms[0]?.coverages.map((c) => c.id);
    expect(ids).toHaveLength(1);
    expect(saved?.coverages.map((c) => c.id)).not.toContain(ids?.[0]);
  });
});

describe('the policies listed for a car', () => {
  test('leave out a policy on the car that another account owns', async () => {
    const camry = await seedVehicle(ctx);
    const own = await seedPolicy([camry]);
    const foreign = await seedPolicy([camry]);
    const stranger = await createInvitee(ctx, 'details-foreign-owner');
    await ctx.sql.run('UPDATE insurance_policies SET user_id = ? WHERE id = ?', [
      stranger.id,
      foreign.id,
    ]);
    const res = await ctx.authed('GET', `/api/v1/insurance/vehicles/${camry}/policies`);
    expect(res.status).toBe(200);
    const listed = (await json<DataEnvelope<Policy[]>>(res)).data;
    expect(listed.map((p) => p.id)).toEqual([own.id]);
  });
});

describe.skipIf(!ON_POSTGRES)('a detail save by an owner with no preferences row', () => {
  const preferences = () =>
    ctx.sql.all('SELECT user_id FROM user_preferences WHERE user_id = ?', [ctx.user.id]);

  test('the row exists before the term save takes its locks', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    const write = detailsWrite.replaceTermDetails;
    let atWrite: unknown[] = [];
    const spy = spyOn(detailsWrite, 'replaceTermDetails').mockImplementation(
      async (target, input, db) => {
        atWrite = await preferences();
        return write(target, input, db);
      }
    );
    let res: Response;
    try {
      res = await ctx.authed('PUT', termPath(policy), { discounts: [{ label: 'Paperless' }] });
    } finally {
      spy.mockRestore();
    }
    expect(res.status, await res.clone().text()).toBe(200);
    expect(atWrite).toEqual([{ user_id: ctx.user.id }]);
  });

  test('the row exists before the policy save takes its locks', async () => {
    const policy = await seedPolicy([await seedVehicle(ctx)]);
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    const write = detailsWrite.replacePolicyDetails;
    let atWrite: unknown[] = [];
    const spy = spyOn(detailsWrite, 'replacePolicyDetails').mockImplementation(
      async (loaded, input, db) => {
        atWrite = await preferences();
        return write(loaded, input, db);
      }
    );
    let res: Response;
    try {
      res = await ctx.authed('PUT', detailsPath(policy), { drivers: [{ name: 'Sam' }] });
    } finally {
      spy.mockRestore();
    }
    expect(res.status, await res.clone().text()).toBe(200);
    expect(atWrite).toEqual([{ user_id: ctx.user.id }]);
  });
});
