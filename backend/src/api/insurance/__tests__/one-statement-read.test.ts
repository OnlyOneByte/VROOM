import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { withoutUnreleasedColumns } from '../../../db/schema';
import { countStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { readPolicies } from '../policy-reads';

let ctx: TestApp;
let cars: string[];
let policyId: string;
let termIds: string[];

beforeEach(async () => {
  ctx = await createTestApp();
  cars = [await seedVehicle(ctx, { make: 'Honda' }), await seedVehicle(ctx, { make: 'Mazda' })];
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme',
    terms: [
      {
        startDate: '2023-01-01',
        endDate: '2024-01-01',
        totalCost: 900,
        deductibleAmount: 500,
        vehicleCoverage: { vehicleIds: cars },
      },
      {
        startDate: '2024-01-01',
        endDate: '2025-01-01',
        totalCost: 1000,
        vehicleCoverage: { vehicleIds: cars },
      },
    ],
  });
  const body =
    await json<DataEnvelope<{ id: string; terms: { id: string; startDate: string }[] }>>(res);
  policyId = body.data.id;
  termIds = [...body.data.terms]
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((t) => t.id);
  const [first = '', second = ''] = termIds;
  await ctx.sql.run(
    "INSERT INTO insurance_coverages (id, term_id, vehicle_id, code, deductible) VALUES ('cov-car', ?, ?, 'collision', 50000)",
    [second, cars[0] ?? '']
  );
  await ctx.sql.run(
    "INSERT INTO insurance_policy_drivers (id, policy_id, name, position) VALUES ('drv-2', ?, 'Robin', 2), ('drv-1', ?, 'Sam', 1)",
    [policyId, policyId]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('disc-1', ?, 'Multi-car', 5000)",
    [first]
  );
  await seedOtherAccount();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedOtherAccount() {
  const other = await createInvitee(ctx, 'other-owner');
  const car = await other.request('POST', '/api/v1/vehicles', {
    make: 'X',
    model: 'Y',
    year: 2020,
  });
  const carId = (await json<DataEnvelope<{ id: string }>>(car)).data.id;
  const policy = await repos().insurancePolicies.create(
    {
      company: 'Other',
      terms: [
        {
          startDate: new Date('2024-01-01'),
          endDate: new Date('2025-01-01'),
          vehicleCoverage: { vehicleIds: [carId] },
        },
      ],
    },
    other.id
  );
  const term = policy.terms[0]?.id ?? '';
  await ctx.sql.run(
    "INSERT INTO insurance_coverages (id, term_id, code, deductible) VALUES ('leak-cov', ?, 'collision', 1)",
    [term]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_policy_drivers (id, policy_id, name, position) VALUES ('leak-drv', ?, 'Leak', 0)",
    [policy.id]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES ('leak-disc', ?, 'Leak', 1)",
    [term]
  );
}

const base = (p: Record<string, unknown> & { terms: Record<string, unknown>[] }) => {
  const { drivers: _d, terms, ...rest } = p;
  return {
    ...rest,
    terms: terms.map(({ vehicles: _v, coverages: _c, discounts: _x, premiumRows: _p, ...t }) => t),
  };
};

const released = (policies: readonly ({ terms: object[] } | null | undefined)[]) =>
  policies.map((p) =>
    p ? { ...p, terms: p.terms.map((t) => withoutUnreleasedColumns('insurance_terms', t)) } : p
  );

describe('reading insurance in one statement', () => {
  test.each([
    [
      'an account',
      () => ({ userId: ctx.user.id }),
      () => repos().insurancePolicies.findByUserId(ctx.user.id),
    ],
    [
      'a policy',
      () => ({ policyId }),
      async () => [await repos().insurancePolicies.findById(policyId)],
    ],
    [
      'a car',
      () => ({ vehicleId: cars[0] ?? '' }),
      () => repos().insurancePolicies.findByVehicleId(cars[0] ?? ''),
    ],
  ] as const)('matches the per-table reads for %s, in one statement', async (_, scope, legacy) => {
    const { result, statements } = await countStatements(() => readPolicies(scope()));
    expect(statements).toBe(1);
    expect(result.policies.map((p) => base(p as never))).toEqual(
      released((await legacy()) as never) as never
    );
  });

  test('brings the coverages, cars, drivers and discounts of the account, and nothing else', async () => {
    const { policies, scaleOf } = await readPolicies({ userId: ctx.user.id });
    const [policy] = policies;
    expect(policy?.drivers.map((d) => d.id)).toEqual(['drv-1', 'drv-2']);
    const [newest, oldest] = policy?.terms ?? [];
    expect(newest?.coverages.map((c) => c.id)).toEqual(['cov-car']);
    expect(oldest?.coverages.map((c) => c.id)).toEqual([`legacy-ded-${oldest?.id}`]);
    expect(oldest?.discounts.map((d) => [d.id, d.amount])).toEqual([['disc-1', 5000]]);
    expect(newest?.vehicles.map((v) => v.premiumAmount)).toEqual([50000, 50000]);
    expect(newest?.premiumRows.map((r) => r.expenseAmount)).toEqual([50000, 50000]);
    expect(scaleOf(ctx.user.id)).toBe(100);
    expect(JSON.stringify(policies)).not.toContain('leak-');
  });

  test('a car with no policy reads as empty', async () => {
    const lone = await seedVehicle(ctx, { make: 'Lone' });
    expect((await readPolicies({ vehicleId: lone })).policies).toEqual([]);
  });
});
