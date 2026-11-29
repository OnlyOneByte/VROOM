import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { getTableColumns } from 'drizzle-orm';
import { expenses } from '../../../db/sqlite/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { SQLITE_MAX_BIND_PARAMS } from '../../../utils/chunk';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const EXPENSES_OVER_CAP = 3000;
const REMINDERS_OVER_CAP = 2700;

const ROWS_PER_INSERT = 200;

async function countOf(table: string): Promise<number> {
  const row = await ctx.sql.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(row?.n);
}

async function insertRows(
  table: string,
  columns: string[],
  rows: (string | number)[][]
): Promise<void> {
  const tuple = `(${columns.map(() => '?').join(', ')})`;
  for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) {
    const batch = rows.slice(start, start + ROWS_PER_INSERT);
    await ctx.sql.run(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${batch.map(() => tuple).join(', ')}`,
      batch.flat()
    );
  }
}

const EXPENSE_COLUMNS = ['id', 'vehicle_id', 'user_id', 'category', 'date', 'expense_amount'];

async function roundTripReplace(): Promise<void> {
  const { backupService } = await import('../backup');
  const { restoreService } = await import('../restore');
  const zip = await backupService.exportAsZip(ctx.user.id);
  const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
  expect(result.success, JSON.stringify(result)).toBe(true);
}

describe('restore of a backup larger than one statement can bind', () => {
  test(`${EXPENSES_OVER_CAP} expenses round-trip through export → replace-restore`, async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Toyota', model: 'Corolla', year: 2014 });

    await insertRows(
      'expenses',
      EXPENSE_COLUMNS,
      Array.from({ length: EXPENSES_OVER_CAP }, (_, i) => [
        `exp-cap-${i}`,
        vehicleId,
        ctx.user.id,
        'fuel',
        1_600_000_000 + i * 60,
        4000 + i,
      ])
    );
    expect(await countOf('expenses')).toBe(EXPENSES_OVER_CAP);

    await roundTripReplace();

    expect(await countOf('expenses'), 'every expense came back').toBe(EXPENSES_OVER_CAP);
    for (const i of [0, Math.floor(EXPENSES_OVER_CAP / 2), EXPENSES_OVER_CAP - 1]) {
      const row = await ctx.sql.get<{ expense_amount: number | string }>(
        'SELECT expense_amount FROM expenses WHERE id = ?',
        [`exp-cap-${i}`]
      );
      expect(row, `expense ${i} survived`).toBeTruthy();
      expect(Number(row?.expense_amount)).toBe(4000 + i);
    }
  });

  test(`${REMINDERS_OVER_CAP} reminders (the widest table) round-trip through export → replace-restore`, async () => {
    await insertRows(
      'reminders',
      ['id', 'user_id', 'name', 'type', 'frequency', 'start_date'],
      Array.from({ length: REMINDERS_OVER_CAP }, (_, i) => [
        `rem-cap-${i}`,
        ctx.user.id,
        `Reminder ${i}`,
        'notification',
        'monthly',
        1_600_000_000,
      ])
    );
    expect(await countOf('reminders')).toBe(REMINDERS_OVER_CAP);

    await roundTripReplace();

    expect(await countOf('reminders'), 'every reminder came back').toBe(REMINDERS_OVER_CAP);
    const last = await ctx.sql.get<{ name: string }>('SELECT name FROM reminders WHERE id = ?', [
      `rem-cap-${REMINDERS_OVER_CAP - 1}`,
    ]);
    expect(last?.name).toBe(`Reminder ${REMINDERS_OVER_CAP - 1}`);
  });

  test('merge keeps every row already here and adds back the missing ones, across batch boundaries', async () => {
    const collidingRows = 3001;
    expect(collidingRows * Object.keys(getTableColumns(expenses)).length).toBeGreaterThan(
      SQLITE_MAX_BIND_PARAMS
    );
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2016 });
    await insertRows(
      'expenses',
      EXPENSE_COLUMNS,
      Array.from({ length: collidingRows }, (_, i) => [
        `exp-merge-${i}`,
        vehicleId,
        ctx.user.id,
        'fuel',
        1_600_000_000 + i * 60,
        2500,
      ])
    );

    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run('DELETE FROM expenses WHERE CAST(substr(id, 11) AS INTEGER) % 2 = 0');
    const deleted = Math.ceil(collidingRows / 2);
    await ctx.sql.run("UPDATE expenses SET expense_amount = 9999 WHERE id = 'exp-merge-1'");

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');

    expect(result.success, JSON.stringify(result.kept)).toBe(true);
    expect(result.imported?.expenses).toBe(deleted);
    expect(result.kept?.expenses).toBe(collidingRows - deleted);
    expect(await countOf('expenses')).toBe(collidingRows);
    const kept = await ctx.sql.get<{ expense_amount: number | string }>(
      "SELECT expense_amount FROM expenses WHERE id = 'exp-merge-1'"
    );
    expect(Number(kept?.expense_amount), 'the row already here is not overwritten').toBe(9999);
  });
});
