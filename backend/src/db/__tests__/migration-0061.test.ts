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
import { seedVehicle } from '../../test-helpers/seed';

const read = (file: string) =>
  readFileSync(
    join(import.meta.dir, ON_POSTGRES ? '../../../drizzle-pg' : '../../../drizzle', file),
    'utf8'
  );

const SWITCH_OVER = ON_POSTGRES
  ? '0033_insurance_switch_over.sql'
  : '0061_insurance_switch_over.sql';
const FIRST_FILL = ON_POSTGRES
  ? '0032_insurance_schema_b_backfill.sql'
  : '0060_insurance_schema_b_backfill.sql';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const statements = (file: string) =>
  read(file)
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean);

const switchOver = async () => {
  for (const statement of statements(SWITCH_OVER)) await ctx.sql.run(statement);
};

describe('migration: switching insurance over to the structured fields', () => {
  test('runs the same statements as the first structured fill, in a file of its own', () => {
    expect([...statements(SWITCH_OVER)].sort()).toEqual([...statements(FIRST_FILL)].sort());
    expect(read(SWITCH_OVER)).not.toBe(read(FIRST_FILL));
  });

  test('picks up edits made to the old fields before the switch-over', async () => {
    const car = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme',
      terms: [
        {
          startDate: '2024-01-01',
          endDate: '2025-01-01',
          policyNumber: 'A-1',
          coverageDescription: 'Before',
          vehicleCoverage: { vehicleIds: [car] },
        },
      ],
    });
    const body = await json<DataEnvelope<{ id: string; terms: { id: string }[] }>>(res);
    expect(res.status).toBe(201);
    const termId = body.data.terms[0]?.id ?? '';
    await ctx.sql.run(
      "UPDATE insurance_terms SET policy_number = 'B-2', coverage_description = 'After', premium_frequency = 'Quarterly', deductible_amount = 25000 WHERE id = ?",
      [termId]
    );

    await switchOver();

    expect(
      await ctx.sql.get(
        'SELECT coverage_notes, payment_plan, policy_number_override FROM insurance_terms WHERE id = ?',
        [termId]
      )
    ).toEqual({ coverage_notes: 'After', payment_plan: 'quarterly', policy_number_override: null });
    expect(
      await ctx.sql.get('SELECT policy_number FROM insurance_policies WHERE id = ?', [body.data.id])
    ).toEqual({ policy_number: 'B-2' });
    const legacy = (await ctx.sql.get('SELECT deductible FROM insurance_coverages WHERE id = ?', [
      `legacy-ded-${termId}`,
    ])) as { deductible: number | string };
    expect(Number(legacy.deductible)).toBe(25000);
  });
});
