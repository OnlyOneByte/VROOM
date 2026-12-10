import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const STAT_TABLES = ['expenses', 'odometer_entries', 'trips'];

async function plannerRowEstimates(): Promise<Record<string, number>> {
  const rows = (await ctx.sql.all(
    `SELECT relname AS name, reltuples AS estimate FROM pg_class
     WHERE relkind = 'r' AND relname IN ('expenses', 'odometer_entries', 'trips')`
  )) as { name: string; estimate: number }[];
  return Object.fromEntries(rows.map((row) => [row.name, Number(row.estimate)]));
}

async function backupWithExpenses(n: number): Promise<Buffer> {
  const res = await ctx.authed('POST', '/api/v1/vehicles', {
    make: 'Honda',
    model: 'Fit',
    year: 2018,
  });
  const carId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
  for (let i = 0; i < n; i++) {
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup)
       VALUES (?, ?, ?, 'fuel', ?, 2500, FALSE)`,
      [`e-${i}`, carId, ctx.user.id, 1_600_000_000 + i * 86_400]
    );
  }
  const { backupService } = await import('../backup');
  return backupService.exportAsZip(ctx.user.id);
}

describe.skipIf(!ON_POSTGRES)('restore on Postgres', () => {
  test('leaves the restored tables with planner statistics', async () => {
    const zip = await backupWithExpenses(12);
    await ctx.sql.run('TRUNCATE expenses, odometer_entries, trips CASCADE');
    expect(Object.values(await plannerRowEstimates())).toEqual([-1, -1, -1]);

    const { restoreService } = await import('../restore');
    await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');

    const estimates = await plannerRowEstimates();
    expect(Object.keys(estimates).sort()).toEqual(STAT_TABLES);
    expect(estimates.expenses).toBe(12);
    expect(estimates.odometer_entries).toBe(0);
    expect(estimates.trips).toBe(0);
  });

  test('a preview does not refresh them', async () => {
    const zip = await backupWithExpenses(3);
    await ctx.sql.run('TRUNCATE expenses, odometer_entries, trips CASCADE');

    const { restoreService } = await import('../restore');
    await restoreService.restoreFromBackup(ctx.user.id, zip, 'preview');

    expect(Object.values(await plannerRowEstimates())).toEqual([-1, -1, -1]);
  });

  test('a restore that rolls back does not refresh them', async () => {
    const zip = await backupWithExpenses(3);
    await ctx.sql.run('TRUNCATE expenses, odometer_entries, trips CASCADE');
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('them', 't@test.invalid', 'T')"
    );
    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('their-car', 'them', 'Kia', 'Rio', 2020)"
    );
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup)
       VALUES ('e-0', 'their-car', 'them', 'fuel', 1600000000, 2500, FALSE)`
    );

    const { restoreService } = await import('../restore');
    await expect(restoreService.restoreFromBackup(ctx.user.id, zip, 'replace')).rejects.toThrow(
      'nothing was restored'
    );

    expect(Object.values(await plannerRowEstimates())).toEqual([-1, -1, -1]);
  });
});
