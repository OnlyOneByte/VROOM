import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ValidationError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let first: string;
let second: string;
let loan: string;

beforeEach(async () => {
  ctx = await createTestApp();
  first = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
  second = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2022 });
  const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${first}/financing`, {
    financingType: 'loan',
    provider: 'TestBank',
    originalAmount: 20000,
    termMonths: 60,
    startDate: '2024-01-01T00:00:00.000Z',
    paymentAmount: 400,
    apr: 5,
  });
  expect(res.status, await res.text()).toBeLessThan(300);
  const row = (await ctx.sql.get('SELECT id FROM vehicle_financing WHERE vehicle_id = ?', [
    first,
  ])) as { id: string };
  loan = row.id;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function payment(id: string, vehicleId: string, groupId?: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup, group_id, group_total, split_method, source_type, source_id)
     VALUES (?, ?, ?, 'financial', 1717200000, 40000, FALSE, ?, ?, ?, 'financing', ?)`,
    [
      id,
      vehicleId,
      ctx.user.id,
      groupId ?? null,
      groupId ? 80000 : null,
      groupId ? 'even' : null,
      loan,
    ]
  );
}

async function expenseIds(): Promise<string[]> {
  const rows = (await ctx.sql.all('SELECT id FROM expenses ORDER BY id')) as { id: string }[];
  return rows.map((row) => row.id);
}

async function services() {
  const { backupService } = await import('../backup');
  const { restoreService } = await import('../restore');
  const { ZipArchive } = await import('../../../test-helpers/zip-archive');
  return { backupService, restoreService, ZipArchive };
}

async function refusal(zip: Buffer, mode: 'replace' | 'merge'): Promise<string> {
  const { restoreService } = await services();
  const error = await restoreService.restoreFromBackup(ctx.user.id, zip, mode).then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ValidationError);
  return JSON.stringify((error as ValidationError).details ?? error);
}

describe('restore keeps loan payments on the loan’s own car', () => {
  test('a payment on the loan’s car restores (control)', async () => {
    await payment('own-car-payment', first);
    const { backupService, restoreService } = await services();
    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await expenseIds()).toEqual(['own-car-payment']);
  });

  test.each(['replace', 'merge'] as const)(
    'with %s, a backup linking a loan on another car is refused, and nothing changes',
    async (mode) => {
      await payment('own-car-payment', first);
      await payment('other-car-payment', second);
      const { backupService } = await services();
      const zip = await backupService.exportAsZip(ctx.user.id);
      expect(await refusal(zip, mode)).toContain('other-car-payment');
      expect(await expenseIds()).toEqual(['other-car-payment', 'own-car-payment']);
    }
  );

  test('a loan payment split across cars is refused', async () => {
    await payment('loan-split-first', first, 'loan-split');
    await payment('loan-split-second', second, 'loan-split');
    const { backupService } = await services();
    const zip = await backupService.exportAsZip(ctx.user.id);
    const details = await refusal(zip, 'replace');
    expect(details.match(/split across vehicles/g)).toHaveLength(1);
    expect(details).toContain('Split loan-split ');
  });

  test('merge keeps a payment on the loan’s own car (control)', async () => {
    await payment('own-car-payment', first);
    const { backupService, restoreService } = await services();
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run("DELETE FROM expenses WHERE id = 'own-car-payment'");

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await expenseIds()).toEqual(['own-car-payment']);
  });

  test('merge reads the loan’s car from the database, not the backup', async () => {
    await payment('second-car-payment', second);
    const { backupService, restoreService, ZipArchive } = await services();
    const archive = new ZipArchive(await backupService.exportAsZip(ctx.user.id));
    const csv = archive.getEntry('vehicle_financing.csv')?.getData().toString('utf-8') ?? '';
    expect(csv).toContain(first);
    archive.updateFile('vehicle_financing.csv', Buffer.from(csv.split(first).join(second)));
    await ctx.sql.run("DELETE FROM expenses WHERE id = 'second-car-payment'");

    const result = await restoreService.restoreFromBackup(ctx.user.id, archive.toBuffer(), 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await expenseIds()).toEqual([]);
  });
});
