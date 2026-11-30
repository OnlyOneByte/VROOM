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

const MIGRATION = readFileSync(
  join(
    import.meta.dir,
    ON_POSTGRES
      ? '../../../drizzle-pg/0016_monthly_premium_recount.sql'
      : '../../../drizzle/0044_monthly_premium_recount.sql'
  ),
  'utf8'
);

const YEAR_START = '2024-01-01T12:00:00.000Z';
const YEAR_END = '2025-01-01T12:00:00.000Z';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const seedVehicle = (make: string): Promise<string> =>
  seedVehicleShared(ctx, { make, model: 'Test', year: 2022 });

const recount = () => ctx.sql.run(MIGRATION);

interface PremiumRow {
  id: string;
  expense_amount: number;
  group_total: number;
  vehicle_id: string;
  group_id: string;
  updated_at: number;
}

async function premiumRows(termId: string): Promise<PremiumRow[]> {
  const rows = (await ctx.sql.all(
    'SELECT id, expense_amount, group_total, vehicle_id, group_id, updated_at FROM expenses WHERE source_type = ? AND source_id = ? ORDER BY id',
    ['insurance_term', termId]
  )) as PremiumRow[];
  return rows.map((row) => ({
    ...row,
    expense_amount: Number(row.expense_amount),
    group_total: Number(row.group_total),
    updated_at: Number(row.updated_at),
  }));
}

const amounts = async (termId: string) =>
  (await premiumRows(termId)).map((row) => row.expense_amount).sort((a, b) => a - b);

async function monthlyTerm(
  vehicleIds: string[],
  term: { monthlyCost: number; totalCost?: number; startDate?: string; endDate?: string }
): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Acme Mutual',
    terms: [
      {
        startDate: term.startDate ?? YEAR_START,
        endDate: term.endDate ?? YEAR_END,
        monthlyCost: term.monthlyCost,
        ...(term.totalCost !== undefined && { totalCost: term.totalCost }),
        vehicleCoverage: { vehicleIds },
      },
    ],
  });
  const body = await json<DataEnvelope<{ terms: { id: string }[] }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.terms[0]?.id ?? '';
}

async function overcount(termId: string, perVehicle: number[]): Promise<void> {
  const rows = await premiumRows(termId);
  const total = perVehicle.reduce((sum, cents) => sum + cents, 0);
  for (const [index, row] of rows.entries()) {
    await ctx.sql.run('UPDATE expenses SET expense_amount = ?, group_total = ? WHERE id = ?', [
      perVehicle[index] ?? 0,
      total,
      row.id,
    ]);
  }
}

describe('migration: recounting monthly premiums that were overcounted', () => {
  test('rewrites an overcounted split premium in place, and a second run changes nothing', async () => {
    const v1 = await seedVehicle('Honda');
    const v2 = await seedVehicle('Toyota');
    const termId = await monthlyTerm([v1, v2], { monthlyCost: 100 });
    const before = await premiumRows(termId);
    await overcount(termId, [65000, 65000]);

    await recount();

    const after = await premiumRows(termId);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(after.map((row) => row.expense_amount)).toEqual([60000, 60000]);
    expect(after.map((row) => row.group_total)).toEqual([120000, 120000]);
    expect(new Set(after.map((row) => row.group_id))).toEqual(
      new Set(before.map((row) => row.group_id))
    );
    for (const row of after) {
      expect(row.updated_at).toBeGreaterThan(before[0]?.updated_at ?? 0);
    }

    await recount();
    expect(await premiumRows(termId)).toEqual(after);
  });

  test('keeps the odd cent on the first chosen vehicle', async () => {
    const ids = [await seedVehicle('Honda'), await seedVehicle('Toyota')].sort();
    const [first, second] = [ids[1] as string, ids[0] as string];
    const termId = await monthlyTerm([first, second], {
      monthlyCost: 100.01,
      endDate: '2024-12-01T12:00:00.000Z',
    });
    await overcount(termId, [60006, 60006]);

    await recount();

    const byVehicle = Object.fromEntries(
      (await premiumRows(termId)).map((row) => [row.vehicle_id, row.expense_amount])
    );
    expect(byVehicle).toEqual({ [first]: 55006, [second]: 55005 });
  });

  test('a premium that matches neither count is a user edit and is kept', async () => {
    const termId = await monthlyTerm([await seedVehicle('Honda')], { monthlyCost: 100 });
    await overcount(termId, [99900]);

    await recount();

    expect(await amounts(termId)).toEqual([99900]);
  });

  test('a term priced by its total is never rewritten, even with a monthly cost', async () => {
    const termId = await monthlyTerm([await seedVehicle('Honda')], {
      monthlyCost: 100,
      totalCost: 1300,
    });

    await recount();

    expect(await amounts(termId)).toEqual([130000]);
  });

  test('a split whose rows no longer add up to its total is kept', async () => {
    const termId = await monthlyTerm([await seedVehicle('Honda'), await seedVehicle('Toyota')], {
      monthlyCost: 100,
    });
    await overcount(termId, [65000, 65000]);
    const [edited] = await premiumRows(termId);
    await ctx.sql.run('UPDATE expenses SET expense_amount = 50000 WHERE id = ?', [
      edited?.id ?? '',
    ]);

    await recount();

    expect(await amounts(termId)).toEqual([50000, 65000]);
  });

  test('a split that no longer covers the same cars is kept', async () => {
    const v1 = await seedVehicle('Honda');
    const v2 = await seedVehicle('Toyota');
    const termId = await monthlyTerm([v1, v2], { monthlyCost: 100 });
    await overcount(termId, [65000, 65000]);
    await ctx.sql.run('DELETE FROM insurance_term_vehicles WHERE term_id = ? AND vehicle_id = ?', [
      termId,
      v2,
    ]);

    await recount();

    expect(await amounts(termId)).toEqual([65000, 65000]);
  });

  describe('a split that was changed by hand is kept', () => {
    let termId: string;
    let first: PremiumRow;
    let v1: string;

    beforeEach(async () => {
      v1 = await seedVehicle('Honda');
      termId = await monthlyTerm([v1, await seedVehicle('Toyota')], { monthlyCost: 100 });
      await overcount(termId, [65000, 65000]);
      [first] = (await premiumRows(termId)) as [PremiumRow];
    });

    const sql = (statement: string, params: SqlParam[] = []) => ctx.sql.run(statement, params);

    test.each([
      [
        'one row lost its group',
        () => sql('UPDATE expenses SET group_id = NULL WHERE id = ?', [first.id]),
      ],
      [
        'one row moved to another group',
        () => sql("UPDATE expenses SET group_id = 'other-group' WHERE id = ?", [first.id]),
      ],
      [
        'it was re-split by amount',
        () => sql("UPDATE expenses SET split_method = 'absolute' WHERE source_id = ?", [termId]),
      ],
      [
        'its total no longer matches the old count',
        () => sql('UPDATE expenses SET group_total = 1 WHERE source_id = ?', [termId]),
      ],
      [
        'both rows are on the same car',
        () => sql('UPDATE expenses SET vehicle_id = ? WHERE source_id = ?', [v1, termId]),
      ],
      [
        'one row moved to a car the term does not cover',
        async () => {
          const v3 = await seedVehicle('Mazda');
          await sql('UPDATE expenses SET vehicle_id = ? WHERE id = ?', [v3, first.id]);
        },
      ],
      [
        'its rows belong to someone other than the policy owner',
        async () => {
          await sql(
            "INSERT INTO users (id, email, display_name) VALUES ('someone-else', 'else@example.com', 'Else')"
          );
          await sql("UPDATE expenses SET user_id = 'someone-else' WHERE source_id = ?", [termId]);
        },
      ],
      [
        'the term now covers another car',
        async () => {
          const v3 = await seedVehicle('Mazda');
          await sql(
            'INSERT INTO insurance_term_vehicles (term_id, vehicle_id, position) VALUES (?, ?, 999)',
            [termId, v3]
          );
        },
      ],
    ])('when %s', async (_name, tamper) => {
      await tamper();
      const before = await premiumRows(termId);

      await recount();

      expect(await premiumRows(termId)).toEqual(before);
    });
  });

  test('a correctly counted premium is left alone', async () => {
    const termId = await monthlyTerm([await seedVehicle('Honda')], { monthlyCost: 100 });
    const before = await premiumRows(termId);

    await recount();

    expect(await premiumRows(termId)).toEqual(before);
  });

  test('a premium whose term counts the same months both ways keeps its cents and its stamp', async () => {
    const ids = [await seedVehicle('Honda'), await seedVehicle('Toyota')].sort();
    const [first, second] = [ids[1] as string, ids[0] as string];
    const termId = await monthlyTerm([first, second], {
      monthlyCost: 100.01,
      endDate: '2024-11-15T12:00:00.000Z',
    });
    await ctx.sql.run(
      'UPDATE expenses SET expense_amount = CASE WHEN vehicle_id = ? THEN 55005 ELSE 55006 END, updated_at = 1000 WHERE source_id = ?',
      [first, termId]
    );
    const before = await premiumRows(termId);
    expect(before.map((row) => row.group_total)).toEqual([110011, 110011]);

    await recount();

    const after = await premiumRows(termId);
    expect(after).toEqual(before);
    expect(Object.fromEntries(after.map((row) => [row.vehicle_id, row.expense_amount]))).toEqual({
      [first]: 55005,
      [second]: 55006,
    });
    expect(after.map((row) => row.updated_at)).toEqual([1000, 1000]);
  });
});
