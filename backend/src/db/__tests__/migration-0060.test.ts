import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { seedVehicle as seedVehicleShared } from '../../test-helpers/seed';
import type { SqlParam } from '../../test-helpers/test-sql';

const STATEMENTS = readFileSync(
  join(
    import.meta.dir,
    ON_POSTGRES
      ? '../../../drizzle-pg/0032_insurance_schema_b_backfill.sql'
      : '../../../drizzle/0060_insurance_schema_b_backfill.sql'
  ),
  'utf8'
)
  .split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter(Boolean);

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const backfill = async () => {
  for (const statement of STATEMENTS) await ctx.sql.run(statement);
};

const rows = async (statement: string, params: SqlParam[] = []) =>
  (await ctx.sql.all(statement, params)) as Record<string, unknown>[];

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const bool = (value: unknown) => value === true || value === 1;

interface TermInput {
  startDate: string;
  endDate: string;
  [key: string]: unknown;
}

async function createPolicy(vehicleIds: string[], terms: TermInput[]) {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: terms.map((term) => ({ ...term, vehicleCoverage: { vehicleIds } })),
  });
  const body = await json<DataEnvelope<{ id: string; terms: { id: string }[] }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termIds: body.data.terms.map((term) => term.id) };
}

const seedVehicle = (make: string) => seedVehicleShared(ctx, { make, model: 'Test', year: 2022 });

const term = async (id: string) =>
  (
    await rows(
      'SELECT start_date, deductible_amount, coverage_limit, premium_total, payment_plan, first_due_date, coverage_notes, policy_number_override FROM insurance_terms WHERE id = ?',
      [id]
    )
  )[0] ?? {};

const legacy = async (termId: string) =>
  (
    await rows(
      'SELECT id, code, vehicle_id, deductible, limit_amount, label, from_before FROM insurance_coverages WHERE term_id = ? ORDER BY id',
      [termId]
    )
  ).map((row) => ({
    id: row.id,
    code: row.code,
    vehicle_id: row.vehicle_id,
    label: row.label,
    deductible: num(row.deductible),
    limit_amount: num(row.limit_amount),
    from_before: bool(row.from_before),
  }));

const snapshot = async () => ({
  policies: await rows('SELECT * FROM insurance_policies ORDER BY id'),
  terms: await rows('SELECT * FROM insurance_terms ORDER BY id'),
  cars: await rows('SELECT * FROM insurance_term_vehicles ORDER BY term_id, vehicle_id'),
  coverages: await rows('SELECT * FROM insurance_coverages ORDER BY id'),
});

describe('migration: filling the structured insurance fields from existing terms', () => {
  test('copies premiums, plan, notes and per-car shares from each term', async () => {
    const v1 = await seedVehicle('Honda');
    const v2 = await seedVehicle('Toyota');
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [v1, v2],
      [
        {
          startDate: '2024-01-01T12:00:00.000Z',
          endDate: '2025-01-01T12:00:00.000Z',
          totalCost: 1200,
          premiumFrequency: 'Monthly',
          coverageDescription: 'Full cover',
        },
      ]
    );

    await backfill();

    const after = await term(termId);
    expect(num(after.premium_total)).toBe(120000);
    expect(after.payment_plan).toBe('monthly');
    expect(num(after.first_due_date)).toBe(num(after.start_date));
    expect(after.coverage_notes).toBe('Full cover');
    const shares = await rows(
      'SELECT premium_amount FROM insurance_term_vehicles WHERE term_id = ? ORDER BY vehicle_id',
      [termId]
    );
    expect(shares.map((row) => num(row.premium_amount))).toEqual([60000, 60000]);
  });

  test('premium rows that belong to someone else are not counted', async () => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [{ startDate: '2024-01-01', endDate: '2025-01-01', totalCost: 500 }]
    );
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('someone-else', 'else@example.com', 'Else')"
    );
    const [leg] = await rows('SELECT vehicle_id, date FROM expenses WHERE source_id = ?', [termId]);
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id) VALUES ('stray', ?, 'someone-else', 'financial', ?, 99999, 'insurance_term', ?)",
      [String(leg?.vehicle_id), num(leg?.date) ?? 0, termId]
    );

    await backfill();

    expect(num((await term(termId)).premium_total)).toBe(50000);
    const [share] = await rows(
      'SELECT premium_amount FROM insurance_term_vehicles WHERE term_id = ?',
      [termId]
    );
    expect(num(share?.premium_amount)).toBe(50000);
  });

  test.each([
    ['Quarterly', '2025-01-01', 'quarterly'],
    ['Annual', '2025-01-01', 'full'],
    ['One-Time', '2025-01-01', 'full'],
    ['Semi-Annual', '2025-01-01', 'two_pay'],
    ['Semi-Annual', '2024-07-01', 'full'],
    ['monthly', '2025-01-01', 'monthly'],
    ['Every so often', '2025-01-01', null],
  ])('a %s premium on a term ending %s becomes the %s plan', async (frequency, endDate, plan) => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [{ startDate: '2024-01-01', endDate, totalCost: 600, premiumFrequency: frequency }]
    );

    await backfill();

    expect((await term(termId)).payment_plan).toBe(plan);
  });

  test('lifts the newest policy number and agent to the policy and keeps older numbers on their terms', async () => {
    const { policyId, termIds } = await createPolicy(
      [await seedVehicle('Honda')],
      [
        {
          startDate: '2023-01-01',
          endDate: '2024-01-01',
          policyNumber: 'OLD-9',
          agentName: 'Pat',
          agentEmail: 'pat@example.com',
        },
        {
          startDate: '2024-01-01',
          endDate: '2025-01-01',
          policyNumber: 'NEW-1',
          agentName: 'Robin',
          agentPhone: '555-0100',
        },
      ]
    );

    await backfill();

    const [policy] = await rows(
      'SELECT policy_number, agent_name, agent_phone, agent_email FROM insurance_policies WHERE id = ?',
      [policyId]
    );
    expect(policy).toEqual({
      policy_number: 'NEW-1',
      agent_name: 'Robin',
      agent_phone: '555-0100',
      agent_email: 'pat@example.com',
    });
    const overrides = await Promise.all(
      termIds.map(async (id) => (await term(id)).policy_number_override)
    );
    expect(overrides.sort()).toEqual([null, 'OLD-9'].sort());
  });

  test('keeps the old deductible and limit as coverages marked from before', async () => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [
        {
          startDate: '2024-01-01',
          endDate: '2025-01-01',
          deductibleAmount: 500,
          coverageLimit: 100000,
        },
      ]
    );
    const before = await term(termId);

    await backfill();

    expect(await legacy(termId)).toEqual([
      {
        id: `legacy-ded-${termId}`,
        code: 'other',
        vehicle_id: null,
        deductible: num(before.deductible_amount),
        limit_amount: null,
        label: 'Deductible (from before)',
        from_before: true,
      },
      {
        id: `legacy-lim-${termId}`,
        code: 'other',
        vehicle_id: null,
        deductible: null,
        limit_amount: num(before.coverage_limit),
        label: 'Coverage limit (from before)',
        from_before: true,
      },
    ]);
  });

  test('a term without an old deductible or limit gets no coverages', async () => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [{ startDate: '2024-01-01', endDate: '2025-01-01' }]
    );

    await backfill();

    expect(await legacy(termId)).toEqual([]);
  });

  test('a second run changes nothing, and a later run follows edits to the old fields', async () => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [
        {
          startDate: '2024-01-01',
          endDate: '2025-01-01',
          deductibleAmount: 500,
          coverageLimit: 100000,
          coverageDescription: 'First',
        },
      ]
    );
    await backfill();
    const first = await snapshot();

    await backfill();
    expect(await snapshot()).toEqual(first);

    await ctx.sql.run(
      "UPDATE insurance_terms SET deductible_amount = NULL, coverage_limit = 250, coverage_description = 'Second' WHERE id = ?",
      [termId]
    );
    await backfill();

    expect((await legacy(termId)).map((row) => [row.id, row.limit_amount])).toEqual([
      [`legacy-lim-${termId}`, 250],
    ]);
    expect((await term(termId)).coverage_notes).toBe('Second');
  });

  test('a coverage the owner already confirmed is not overwritten', async () => {
    const {
      termIds: [termId = ''],
    } = await createPolicy(
      [await seedVehicle('Honda')],
      [{ startDate: '2024-01-01', endDate: '2025-01-01', deductibleAmount: 500 }]
    );
    await backfill();
    await ctx.sql.run(
      `UPDATE insurance_coverages SET from_before = ${ON_POSTGRES ? 'false' : '0'}, deductible = 12345 WHERE id = ?`,
      [`legacy-ded-${termId}`]
    );

    await backfill();

    expect(await legacy(termId)).toEqual([
      expect.objectContaining({ deductible: 12345, from_before: false }),
    ]);
  });
});
