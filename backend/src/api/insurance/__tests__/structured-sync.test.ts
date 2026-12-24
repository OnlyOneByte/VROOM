import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PaymentPlan } from '../../../db/types';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { paymentPlanFor } from '../structured-sync';
import { transactionPathSwitch } from './transaction-path';

const FILL = readFileSync(
  join(
    import.meta.dir,
    ON_POSTGRES
      ? '../../../../drizzle-pg/0035_insurance_switch_over.sql'
      : '../../../../drizzle/0063_insurance_switch_over.sql'
  ),
  'utf8'
)
  .split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter(Boolean);

const transactionPath = transactionPathSwitch();
let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const rows = async (statement: string, params: string[] = []) =>
  (await ctx.sql.all(statement, params)) as Record<string, unknown>[];

const snapshot = async () => ({
  policies: await rows('SELECT * FROM insurance_policies ORDER BY id'),
  terms: await rows('SELECT * FROM insurance_terms ORDER BY id'),
  cars: await rows('SELECT * FROM insurance_term_vehicles ORDER BY term_id, vehicle_id'),
  coverages: await rows('SELECT * FROM insurance_coverages ORDER BY id'),
});

async function expectFillChangesNothing() {
  const before = await snapshot();
  for (const statement of FILL) await ctx.sql.run(statement);
  expect(await snapshot()).toEqual(before);
}

type Policy = { id: string; terms: { id: string; endDate: string }[] };

async function send(method: string, path: string, body?: unknown) {
  const res = await ctx.authed(method, path, body);
  const parsed = await json<DataEnvelope<Policy>>(res);
  expect(res.status, JSON.stringify(parsed)).toBeLessThan(300);
  return parsed.data;
}

async function twoCarPolicy() {
  const cars = [
    await seedVehicle(ctx, { make: 'Honda' }),
    await seedVehicle(ctx, { make: 'Mazda' }),
  ];
  const policy = await send('POST', '/api/v1/insurance', {
    company: 'Acme',
    terms: [
      {
        startDate: '2024-01-01',
        endDate: '2024-07-01',
        policyNumber: 'P-1',
        agentName: 'Pat',
        totalCost: 600,
        premiumFrequency: 'Monthly',
        deductibleAmount: 500,
        coverageLimit: 100000,
        coverageDescription: 'Full',
        vehicleCoverage: { vehicleIds: cars },
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: cars[0], amount: 400 },
            { vehicleId: cars[1], amount: 200 },
          ],
        },
      },
    ],
  });
  return { policy, cars };
}

describe('saving a policy keeps its structured fields in step with the old ones', () => {
  test('a new policy gets its premium, plan, shares and old coverages straight away', async () => {
    const { policy, cars } = await twoCarPolicy();
    const termId = policy.terms[0]?.id ?? '';

    const term = (
      await rows(
        'SELECT premium_total, payment_plan, coverage_notes FROM insurance_terms WHERE id = ?',
        [termId]
      )
    )[0];
    expect({
      premium_total: Number(term?.premium_total),
      payment_plan: term?.payment_plan,
      coverage_notes: term?.coverage_notes,
    }).toEqual({
      premium_total: 60000,
      payment_plan: 'monthly',
      coverage_notes: 'Full',
    });
    const shares = await rows(
      'SELECT vehicle_id, premium_amount FROM insurance_term_vehicles WHERE term_id = ?',
      [termId]
    );
    expect(Object.fromEntries(shares.map((s) => [s.vehicle_id, Number(s.premium_amount)]))).toEqual(
      {
        [cars[0] as string]: 40000,
        [cars[1] as string]: 20000,
      }
    );
    expect(
      (
        await rows('SELECT id FROM insurance_coverages WHERE term_id = ? ORDER BY id', [termId])
      ).map((r) => r.id)
    ).toEqual([`legacy-ded-${termId}`, `legacy-lim-${termId}`]);
    await expectFillChangesNothing();
  });

  test('adding, editing and deleting terms leaves nothing for the fill to change', async () => {
    const { policy, cars } = await twoCarPolicy();
    const first = policy.terms[0]?.id ?? '';
    const renewed = await send('POST', `/api/v1/insurance/${policy.id}/terms`, {
      startDate: '2024-07-01',
      endDate: '2025-07-01',
      policyNumber: 'P-2',
      totalCost: 700,
      premiumFrequency: 'Semi-Annual',
      vehicleCoverage: { vehicleIds: [cars[0]] },
    });
    await expectFillChangesNothing();
    expect(await rows('SELECT policy_number FROM insurance_policies')).toEqual([
      { policy_number: 'P-2' },
    ]);

    await send('PUT', `/api/v1/insurance/${policy.id}/terms/${first}`, {
      deductibleAmount: null,
      coverageLimit: 250000,
      premiumFrequency: 'Quarterly',
      coverageDescription: 'Changed',
      totalCost: 900,
      splitConfig: { method: 'even', vehicleIds: cars },
    });
    await expectFillChangesNothing();

    const newest = renewed.terms.find((t) => t.id !== first)?.id ?? '';
    await send('DELETE', `/api/v1/insurance/${policy.id}/terms/${newest}`);
    await expectFillChangesNothing();
    expect(await rows('SELECT policy_number FROM insurance_policies')).toEqual([
      { policy_number: 'P-1' },
    ]);
  });

  test('a coverage the owner confirmed is left alone on a later save', async () => {
    const { policy } = await twoCarPolicy();
    const termId = policy.terms[0]?.id ?? '';
    await ctx.sql.run(
      `UPDATE insurance_coverages SET from_before = ${ON_POSTGRES ? 'false' : '0'}, deductible = 12345 WHERE id = ?`,
      [`legacy-ded-${termId}`]
    );

    await send('PUT', `/api/v1/insurance/${policy.id}/terms/${termId}`, { deductibleAmount: 750 });

    const [row] = await rows('SELECT deductible FROM insurance_coverages WHERE id = ?', [
      `legacy-ded-${termId}`,
    ]);
    expect(Number(row?.deductible)).toBe(12345);
  });

  test('a renewal that fails to save leaves no premium expenses behind', async () => {
    transactionPath.use();
    const { policy, cars } = await twoCarPolicy();
    const before = await rows(
      "SELECT id FROM expenses WHERE source_type = 'insurance_term' ORDER BY id"
    );
    if (ON_POSTGRES) {
      await ctx.sql.run(
        "CREATE FUNCTION fail_save() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fail'; END $$ LANGUAGE plpgsql"
      );
      await ctx.sql.run(
        'CREATE TRIGGER fail_save BEFORE UPDATE OF premium_total ON insurance_terms FOR EACH ROW EXECUTE FUNCTION fail_save()'
      );
    } else {
      await ctx.sql.run(
        "CREATE TRIGGER fail_save BEFORE UPDATE OF premium_total ON insurance_terms BEGIN SELECT RAISE(ABORT, 'fail'); END"
      );
    }

    const res = await ctx
      .authed('POST', `/api/v1/insurance/${policy.id}/terms`, {
        startDate: '2024-07-01',
        endDate: '2025-01-01',
        totalCost: 700,
        vehicleCoverage: { vehicleIds: cars },
      })
      .finally(async () => {
        if (ON_POSTGRES) {
          await ctx.sql.run('DROP TRIGGER fail_save ON insurance_terms');
          await ctx.sql.run('DROP FUNCTION fail_save()');
        } else {
          await ctx.sql.run('DROP TRIGGER fail_save');
        }
      });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await rows('SELECT id FROM insurance_terms')).map((r) => r.id)).toEqual([
      policy.terms[0]?.id,
    ]);
    expect(
      await rows("SELECT id FROM expenses WHERE source_type = 'insurance_term' ORDER BY id")
    ).toEqual(before);
  });

  test.each<[string | null, string, PaymentPlan | null]>([
    [' Monthly ', '2025-01-01', 'monthly'],
    ['ANNUAL', '2025-01-01', 'full'],
    ['Semi-Annual', '2025-01-01', 'two_pay'],
    ['Semi-Annual', '2024-07-01', 'full'],
    [null, '2025-01-01', null],
    ['Weekly', '2025-01-01', null],
  ])('a %p premium on a term ending %s maps to %p', (frequency, end, plan) => {
    expect(paymentPlanFor(frequency, new Date('2024-01-01'), new Date(end))).toBe(plan);
  });
});
