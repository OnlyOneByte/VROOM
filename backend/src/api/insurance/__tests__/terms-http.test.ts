import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface TermRow {
  id: string;
  deductibleAmount: number | null;
  coverageLimit: number | null;
  agentName: string | null;
  agentPhone: string | null;
  policyNumber: string | null;
}

interface PolicyRow {
  id: string;
  notes: string | null;
  terms: TermRow[];
}

async function seedPolicyWithTerm(
  vehicleId: string
): Promise<{ policyId: string; termId: string }> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: '2024-01-01T00:00:00.000Z',
        endDate: '2025-01-01T00:00:00.000Z',
        policyNumber: 'POL-123',
        deductibleAmount: 500,
        coverageLimit: 100000,
        agentName: 'Pat Agent',
        agentPhone: '555-0100',
        vehicleCoverage: { vehicleIds: [vehicleId] },
      },
    ],
  });
  const body = await json<DataEnvelope<PolicyRow>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termId: body.data.terms[0].id };
}

describe('insurance term update clears optional fields', () => {
  test('explicit null clears a term field; omitting it preserves the prior value', async () => {
    const vehicleId = await seedVehicle(ctx);
    const { policyId, termId } = await seedPolicyWithTerm(vehicleId);

    const partial = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      policyNumber: 'POL-456',
    });
    const partialBody = await json<DataEnvelope<PolicyRow>>(partial);
    expect(partial.status, JSON.stringify(partialBody)).toBe(200);
    const afterPartial = partialBody.data.terms.find((t) => t.id === termId);
    expect(afterPartial?.policyNumber).toBe('POL-456');
    expect(afterPartial?.deductibleAmount).toBe(500);
    expect(afterPartial?.agentName).toBe('Pat Agent');

    const cleared = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      deductibleAmount: null,
      coverageLimit: null,
      agentName: null,
      agentPhone: null,
      policyNumber: null,
    });
    const clearedBody = await json<DataEnvelope<PolicyRow>>(cleared);
    expect(cleared.status, JSON.stringify(clearedBody)).toBe(200);
    const afterClear = clearedBody.data.terms.find((t) => t.id === termId);
    expect(afterClear?.deductibleAmount).toBeNull();
    expect(afterClear?.coverageLimit).toBeNull();
    expect(afterClear?.agentName).toBeNull();
    expect(afterClear?.agentPhone).toBeNull();
    expect(afterClear?.policyNumber).toBeNull();
  });

  test('policy notes: explicit null clears it; omitting it preserves', async () => {
    const vehicleId = await seedVehicle(ctx);
    const { policyId } = await seedPolicyWithTerm(vehicleId);

    const set = await ctx.authed('PUT', `/api/v1/insurance/${policyId}`, {
      notes: 'Bundled with home insurance',
    });
    const setBody = await json<DataEnvelope<PolicyRow>>(set);
    expect(set.status, JSON.stringify(setBody)).toBe(200);
    expect(setBody.data.notes).toBe('Bundled with home insurance');

    const partial = await ctx.authed('PUT', `/api/v1/insurance/${policyId}`, {
      company: 'Renamed Mutual',
    });
    const partialBody = await json<DataEnvelope<PolicyRow>>(partial);
    expect(partial.status, JSON.stringify(partialBody)).toBe(200);
    expect(partialBody.data.notes).toBe('Bundled with home insurance');

    const cleared = await ctx.authed('PUT', `/api/v1/insurance/${policyId}`, {
      notes: null,
    });
    const clearedBody = await json<DataEnvelope<PolicyRow>>(cleared);
    expect(cleared.status, JSON.stringify(clearedBody)).toBe(200);
    expect(clearedBody.data.notes).toBeNull();
  });
});

describe('insurance term writes reject a foreign vehicleId', () => {
  async function seedForeignVehicle(id: string): Promise<void> {
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u-foreign-84', 'f84@test.invalid', 'Foreign 84')`
    );
    await ctx.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, 'u-foreign-84', 'Mazda', '3', 2020)`,
      [id]
    );
  }

  async function junctionCountFor(vehicleId: string): Promise<number> {
    const rows = (await ctx.sql.all(
      'SELECT COUNT(*) AS n FROM insurance_term_vehicles WHERE vehicle_id = ?',
      [vehicleId]
    )) as { n: number }[];
    return rows[0]?.n ?? 0;
  }

  test('POST /insurance with a foreign vehicleId → 404, no junction row planted', async () => {
    await seedForeignVehicle('veh-foreign-create');
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          vehicleCoverage: { vehicleIds: ['veh-foreign-create'] },
        },
      ],
    });
    expect(res.status).toBe(404);
    expect(await junctionCountFor('veh-foreign-create')).toBe(0);
  });

  test('POST /insurance/:id/terms with a foreign vehicleId → 404, no junction row planted', async () => {
    const ownVehicle = await seedVehicle(ctx);
    const { policyId } = await seedPolicyWithTerm(ownVehicle);
    await seedForeignVehicle('veh-foreign-addterm');

    const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/terms`, {
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2026-01-01T00:00:00.000Z',
      vehicleCoverage: { vehicleIds: ['veh-foreign-addterm'] },
    });
    expect(res.status).toBe(404);
    expect(await junctionCountFor('veh-foreign-addterm')).toBe(0);
  });

  test('PUT /insurance/:id/terms/:termId re-pointing coverage to a foreign vehicleId → 404, original coverage intact', async () => {
    const ownVehicle = await seedVehicle(ctx);
    const { policyId, termId } = await seedPolicyWithTerm(ownVehicle);
    await seedForeignVehicle('veh-foreign-updateterm');

    const res = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      vehicleCoverage: { vehicleIds: ['veh-foreign-updateterm'] },
    });
    expect(res.status).toBe(404);
    expect(await junctionCountFor('veh-foreign-updateterm')).toBe(0);
    expect(await junctionCountFor(ownVehicle)).toBe(1);
  });

  test('a term write with an owned vehicleId still succeeds', async () => {
    const ownVehicle = await seedVehicle(ctx);
    const { policyId } = await seedPolicyWithTerm(ownVehicle);
    const second = await seedVehicle(ctx);

    const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/terms`, {
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2026-01-01T00:00:00.000Z',
      vehicleCoverage: { vehicleIds: [second] },
    });
    expect(res.status).toBe(201);
    expect(await junctionCountFor(second)).toBe(1);
  });
});

describe('a term cost update replaces its premium expense', () => {
  async function premiumExpenses(termId: string): Promise<{ count: number; total: number }> {
    const rows = (await ctx.sql.all(
      "SELECT expense_amount AS amt FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?",
      [termId]
    )) as { amt: number }[];
    const total = rows.reduce((s, r) => s + (r.amt ?? 0), 0);
    return { count: rows.length, total: Math.round(total * 100) / 100 };
  }

  test('changing a term totalCost deletes the old premium siblings and re-creates them at the new cost', async () => {
    const v1 = await seedVehicle(ctx);
    const v2 = await seedVehicle(ctx);
    const created = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme Mutual',
      terms: [
        {
          startDate: '2024-01-01T00:00:00.000Z',
          endDate: '2025-01-01T00:00:00.000Z',
          totalCost: 1200,
          vehicleCoverage: { vehicleIds: [v1, v2] },
        },
      ],
    });
    const body = await json<DataEnvelope<PolicyRow>>(created);
    expect(created.status, JSON.stringify(body)).toBe(201);
    const policyId = body.data.id;
    const termId = body.data.terms[0].id;

    const before = await premiumExpenses(termId);
    expect(before.count).toBe(2);
    expect(before.total).toBe(120000);

    const upd = await ctx.authed('PUT', `/api/v1/insurance/${policyId}/terms/${termId}`, {
      totalCost: 1800,
      vehicleCoverage: { vehicleIds: [v1, v2] },
    });
    expect(upd.status, await upd.text()).toBeLessThan(300);

    const after = await premiumExpenses(termId);
    expect(after.count).toBe(2);
    expect(after.total).toBe(180000);
  });
});

describe("a monthly-priced term's premium is capped like an expense", () => {
  const CAP_MESSAGE = "A term's premium can be at most 1000000";
  const yearTerm = (vehicleId: string, monthlyCost: number) => ({
    startDate: '2024-01-01T00:00:00.000Z',
    endDate: '2025-01-01T00:00:00.000Z',
    monthlyCost,
    vehicleCoverage: { vehicleIds: [vehicleId] },
  });
  const premiumCount = async (termId: string) =>
    (
      (await ctx.sql.get(
        "SELECT COUNT(*) AS n FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?",
        [termId]
      )) as { n: number }
    ).n;

  test('creating a policy or adding a term over the cap is rejected and saves nothing', async () => {
    const vehicleId = await seedVehicle(ctx);
    const create = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme Mutual',
      terms: [yearTerm(vehicleId, 999_999)],
    });
    expect(create.status).toBe(400);
    expect(await create.text()).toContain(CAP_MESSAGE);
    const policies = await json<DataEnvelope<PolicyRow[]>>(
      await ctx.authed('GET', '/api/v1/insurance')
    );
    expect(policies.data).toHaveLength(0);

    const { policyId } = await seedPolicyWithTerm(vehicleId);
    const add = await ctx.authed(
      'POST',
      `/api/v1/insurance/${policyId}/terms`,
      yearTerm(vehicleId, 999_999)
    );
    expect(add.status).toBe(400);
    expect(await add.text()).toContain(CAP_MESSAGE);

    const underCap = await ctx.authed('POST', `/api/v1/insurance/${policyId}/terms`, {
      ...yearTerm(vehicleId, 80_000),
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2026-01-01T00:00:00.000Z',
    });
    expect(underCap.status).toBe(201);
  });

  test('an update that pushes the premium over the cap is rejected and keeps the term as it was', async () => {
    const vehicleId = await seedVehicle(ctx);
    const create = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme Mutual',
      terms: [yearTerm(vehicleId, 100)],
    });
    const { data } = await json<DataEnvelope<PolicyRow>>(create);
    const termId = data.terms[0].id;

    const res = await ctx.authed('PUT', `/api/v1/insurance/${data.id}/terms/${termId}`, {
      monthlyCost: 999_999,
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(CAP_MESSAGE);

    const after = await json<
      DataEnvelope<PolicyRow & { terms: Array<TermRow & { monthlyCost: number }> }>
    >(await ctx.authed('GET', `/api/v1/insurance/${data.id}`));
    expect(after.data.terms[0].monthlyCost).toBe(100);
    expect(await premiumCount(termId)).toBe(1);
  });
});
