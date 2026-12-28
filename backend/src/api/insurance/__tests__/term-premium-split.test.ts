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
let carA: string;
let carB: string;

beforeEach(async () => {
  ctx = await createTestApp();
  carA = await seedVehicle(ctx, { nickname: 'A' });
  carB = await seedVehicle(ctx, { nickname: 'B' });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Term {
  id: string;
  premiumSplit: unknown;
}
interface Policy {
  id: string;
  terms: Term[];
}

const TERM = {
  startDate: '2024-01-01T00:00:00.000Z',
  endDate: '2025-01-01T00:00:00.000Z',
};

const byVehicle = (split: unknown) => {
  const { allocations, ...rest } = split as { allocations: Array<{ vehicleId: string }> };
  return {
    ...rest,
    allocations: [...allocations].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
  };
};

async function premiumRows(termId: string) {
  return (await ctx.sql.all(
    `SELECT vehicle_id, expense_amount, split_method FROM expenses
     WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY vehicle_id`,
    [termId]
  )) as Array<{ vehicle_id: string; expense_amount: number; split_method: string }>;
}

const amounts = async (termId: string) =>
  Object.fromEntries((await premiumRows(termId)).map((r) => [r.vehicle_id, r.expense_amount]));

async function createPolicy(term: Record<string, unknown>) {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [{ ...TERM, vehicleCoverage: { vehicleIds: [carA, carB] }, ...term }],
  });
  const body = await json<DataEnvelope<Policy>>(res);
  return { res, body };
}

async function updateTerm(policy: Policy, changes: Record<string, unknown>) {
  const termId = policy.terms[0]?.id as string;
  const res = await ctx.authed('PUT', `/api/v1/insurance/${policy.id}/terms/${termId}`, changes);
  return { res, body: await json<DataEnvelope<Policy>>(res) };
}

describe('an insurance term premium split by Fixed $ or %', () => {
  test('a Fixed $ split creates premium rows with those amounts and reads back', async () => {
    const splitConfig = {
      method: 'absolute',
      allocations: [
        { vehicleId: carA, amount: 900 },
        { vehicleId: carB, amount: 300 },
      ],
    };
    const { res, body } = await createPolicy({ totalCost: 1200, splitConfig });

    expect(res.status, JSON.stringify(body)).toBe(201);
    const termId = body.data.terms[0]?.id as string;
    expect(await amounts(termId)).toEqual({ [carA]: 90_000, [carB]: 30_000 });
    expect(byVehicle(body.data.terms[0]?.premiumSplit)).toEqual(byVehicle(splitConfig));
  });

  test('a % split is kept in proportion when the cost changes', async () => {
    const { body } = await createPolicy({
      totalCost: 1000,
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: carA, percentage: 75 },
          { vehicleId: carB, percentage: 25 },
        ],
      },
    });
    const termId = body.data.terms[0]?.id as string;
    expect(await amounts(termId)).toEqual({ [carA]: 75_000, [carB]: 25_000 });

    const updated = await updateTerm(body.data, { totalCost: 2000 });

    expect(updated.res.status, JSON.stringify(updated.body)).toBe(200);
    expect(await amounts(termId)).toEqual({ [carA]: 150_000, [carB]: 50_000 });
    expect(byVehicle(updated.body.data.terms[0]?.premiumSplit)).toEqual(
      byVehicle({
        method: 'percentage',
        allocations: [
          { vehicleId: carA, percentage: 75 },
          { vehicleId: carB, percentage: 25 },
        ],
      })
    );
  });

  test('changing only the split rebuilds the premium rows', async () => {
    const { body } = await createPolicy({ totalCost: 1200 });
    const termId = body.data.terms[0]?.id as string;
    expect(await amounts(termId)).toEqual({ [carA]: 60_000, [carB]: 60_000 });

    const updated = await updateTerm(body.data, {
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: carA, amount: 1000 },
          { vehicleId: carB, amount: 200 },
        ],
      },
    });

    expect(updated.res.status, JSON.stringify(updated.body)).toBe(200);
    expect(await amounts(termId)).toEqual({ [carA]: 100_000, [carB]: 20_000 });
  });

  test('a cost change that no longer matches a Fixed $ split is refused and nothing changes', async () => {
    const { body } = await createPolicy({
      totalCost: 1200,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: carA, amount: 900 },
          { vehicleId: carB, amount: 300 },
        ],
      },
    });
    const termId = body.data.terms[0]?.id as string;

    const refused = await updateTerm(body.data, { totalCost: 1500 });

    expect(refused.res.status).toBe(400);
    const row = (await ctx.sql.get('SELECT total_cost FROM insurance_terms WHERE id = ?', [
      termId,
    ])) as { total_cost: number };
    expect(row.total_cost).toBe(120_000);
    expect(await amounts(termId)).toEqual({ [carA]: 90_000, [carB]: 30_000 });

    const resplit = await updateTerm(body.data, {
      totalCost: 1500,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: carA, amount: 1000 },
          { vehicleId: carB, amount: 500 },
        ],
      },
    });
    expect(resplit.res.status, JSON.stringify(resplit.body)).toBe(200);
    expect(await amounts(termId)).toEqual({ [carA]: 100_000, [carB]: 50_000 });
  });

  test('a monthly-priced term splits the whole premium', async () => {
    const { res, body } = await createPolicy({
      monthlyCost: 100,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: carA, amount: 800 },
          { vehicleId: carB, amount: 400 },
        ],
      },
    });
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(await amounts(body.data.terms[0]?.id as string)).toEqual({
      [carA]: 80_000,
      [carB]: 40_000,
    });
  });

  test.each([
    [
      'amounts that miss the premium',
      {
        method: 'absolute',
        allocations: [
          { vehicleId: 'A', amount: 100 },
          { vehicleId: 'B', amount: 100 },
        ],
      },
    ],
    [
      'percentages that miss 100',
      {
        method: 'percentage',
        allocations: [
          { vehicleId: 'A', percentage: 60 },
          { vehicleId: 'B', percentage: 30 },
        ],
      },
    ],
    [
      'a car the term does not cover',
      {
        method: 'percentage',
        allocations: [
          { vehicleId: 'A', percentage: 50 },
          { vehicleId: 'other-car', percentage: 50 },
        ],
      },
    ],
  ])('a split with %s is refused and no policy is created', async (_label, split) => {
    const ids: Record<string, string> = { A: carA, B: carB };
    const splitConfig = {
      ...split,
      allocations: split.allocations.map((a) => ({
        ...a,
        vehicleId: ids[a.vehicleId] ?? a.vehicleId,
      })),
    };
    const { res } = await createPolicy({ totalCost: 1200, splitConfig });
    expect(res.status).toBe(400);
    expect(await ctx.sql.all('SELECT id FROM insurance_policies')).toEqual([]);
  });

  test('the policy the term form loads carries the split, so a plain edit keeps it', async () => {
    const splitConfig = {
      method: 'absolute',
      allocations: [
        { vehicleId: carA, amount: 900 },
        { vehicleId: carB, amount: 300 },
      ],
    };
    const { body } = await createPolicy({ totalCost: 1200, splitConfig });
    const termId = body.data.terms[0]?.id as string;

    const res = await ctx.authed('GET', `/api/v1/insurance/${body.data.id}`);
    const loaded = await json<DataEnvelope<Policy>>(res);
    expect(res.status).toBe(200);
    const saved = loaded.data.terms[0]?.premiumSplit;
    expect(byVehicle(saved)).toEqual(byVehicle(splitConfig));

    const updated = await updateTerm(body.data, { policyNumber: 'N-1', splitConfig: saved });
    expect(updated.res.status, JSON.stringify(updated.body)).toBe(200);
    expect(await amounts(termId)).toEqual({ [carA]: 90_000, [carB]: 30_000 });
  });

  test('the premium split can only be changed on the term', async () => {
    const { body } = await createPolicy({ totalCost: 1200 });
    const termId = body.data.terms[0]?.id as string;
    const [row] = (await ctx.sql.all(
      `SELECT group_id FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?`,
      [termId]
    )) as Array<{ group_id: string }>;

    const res = await ctx.authed('PUT', `/api/v1/expenses/split/${row?.group_id}`, {
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: carA, amount: 1100 },
          { vehicleId: carB, amount: 100 },
        ],
      },
    });

    expect(res.status).toBe(400);
    expect(await amounts(termId)).toEqual({ [carA]: 60_000, [carB]: 60_000 });
  });

  test('an even term reads back with no premium split', async () => {
    const { body } = await createPolicy({ totalCost: 1200 });
    expect(body.data.terms[0]?.premiumSplit).toBeNull();
  });

  test('someone the car is shared with does not see how the premium is split', async () => {
    await createPolicy({
      totalCost: 1200,
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: carA, percentage: 75 },
          { vehicleId: carB, percentage: 25 },
        ],
      },
    });
    const sharee = await createInvitee(ctx, 'split-sharee');
    await sharee.acceptShare(carA, 'editor');

    const res = await sharee.request('GET', `/api/v1/insurance/vehicles/${carA}/policies`);
    const body = await json<DataEnvelope<Policy[]>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data[0]?.terms[0]).toBeDefined();
    expect(body.data[0]?.terms[0]).not.toHaveProperty('premiumSplit');
    expect(body.data[0]?.terms[0]).not.toHaveProperty('premiumShares');
  });

  test('each car reads back the exact premium it was charged, cent for cent', async () => {
    const { body } = await createPolicy({
      totalCost: 1000.01,
      splitConfig: {
        method: 'percentage',
        allocations: [
          { vehicleId: carA, percentage: 50 },
          { vehicleId: carB, percentage: 50 },
        ],
      },
    });
    const term = body.data.terms[0] as Term & { premiumShares: unknown };
    const stored = Object.entries(await amounts(term.id)).map(([vehicleId, minor]) => ({
      vehicleId,
      amount: minor / 100,
    }));

    expect(stored.reduce((sum, s) => sum + s.amount * 100, 0)).toBe(100_001);
    expect(term.premiumShares).toEqual(stored);
  });
});
