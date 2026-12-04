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

interface ArchiveRow {
  make: string;
  archivedAt: string | null;
  soldAt: string | null;
  salePrice: number | null;
  archiveNote: string | null;
}

async function archiveRows(): Promise<ArchiveRow[]> {
  const res = await ctx.authed('GET', '/api/v1/vehicles?archived=include');
  const body = await json<DataEnvelope<ArchiveRow[]>>(res);
  return body.data
    .map(({ make, archivedAt, soldAt, salePrice, archiveNote }) => ({
      make,
      archivedAt,
      soldAt,
      salePrice,
      archiveNote,
    }))
    .sort((a, b) => a.make.localeCompare(b.make));
}

describe('backup → restore round-trip of a sold car', () => {
  test('the archive date, sale date, sale price and note survive', async () => {
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2015 });
    await seedVehicle(ctx, { make: 'Active', model: 'Car', year: 2020 });
    const res = await ctx.authed('PUT', `/api/v1/vehicles/${sold}/archive`, {
      soldAt: '2024-09-01',
      salePrice: 4500.5,
      note: 'Sold',
    });
    expect(res.status).toBe(200);
    const before = await archiveRows();
    expect(before[1]?.salePrice).toBe(4500.5);

    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(await archiveRows()).toEqual(before);
  });
});

describe('merge restore and an archived car', () => {
  test('adds nothing to a car archived since the backup, and still fills a live one', async () => {
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2015 });
    const live = await seedVehicle(ctx, { make: 'Active', model: 'Car', year: 2020 });
    for (const vehicleId of [sold, live]) {
      const created = await ctx.authed('POST', '/api/v1/expenses', {
        vehicleId,
        category: 'misc',
        expenseAmount: 10,
        date: '2024-06-01T00:00:00.000Z',
      });
      expect(created.status).toBe(201);
    }
    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run('DELETE FROM expenses');
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${sold}/archive`, {})).status).toBe(200);

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);

    const count = async (vehicleId: string) =>
      (
        (await ctx.sql.get('SELECT COUNT(*) AS n FROM expenses WHERE vehicle_id = ?', [
          vehicleId,
        ])) as { n: number }
      ).n;
    expect(await count(sold)).toBe(0);
    expect(await count(live)).toBe(1);
  });

  test('keeps a reminder that also covers an archived car, and its live car expenses', async () => {
    const live = await seedVehicle(ctx, { make: 'Active', model: 'Car', year: 2020 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2015 });
    const created = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Monthly',
      frequency: 'monthly',
      startDate: '2024-01-15T00:00:00.000Z',
      type: 'expense',
      vehicleIds: [live, sold],
      expenseCategory: 'financial',
      expenseAmount: 100,
      expenseSplitConfig: { method: 'even', vehicleIds: [live, sold] },
    });
    expect(created.status).toBe(201);
    expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
    const fromReminder = async () =>
      (
        (await ctx.sql.get(
          "SELECT COUNT(*) AS n FROM expenses WHERE vehicle_id = ? AND source_type = 'reminder'",
          [live]
        )) as { n: number }
      ).n;
    const before = await fromReminder();
    expect(before).toBeGreaterThan(0);

    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run('DELETE FROM expenses');
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${sold}/archive`, {})).status).toBe(200);

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await fromReminder()).toBe(before);
    const onSold = (await ctx.sql.get('SELECT COUNT(*) AS n FROM expenses WHERE vehicle_id = ?', [
      sold,
    ])) as { n: number };
    expect(onSold.n).toBe(0);
  });

  test('does not bring back a reminder whose only car is now archived', async () => {
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2015 });
    const created = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Only sold',
      frequency: 'monthly',
      startDate: '2030-01-15T00:00:00.000Z',
      type: 'notification',
      vehicleIds: [sold],
    });
    const body = await json<DataEnvelope<{ reminder: { id: string } }>>(created);
    expect(created.status).toBe(201);
    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    const removed = await ctx.authed('DELETE', `/api/v1/reminders/${body.data.reminder.id}`);
    expect(removed.status).toBe(200);
    expect((await ctx.authed('PUT', `/api/v1/vehicles/${sold}/archive`, {})).status).toBe(200);

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const rows = (await ctx.sql.get('SELECT COUNT(*) AS n FROM reminders', [])) as { n: number };
    expect(rows.n).toBe(0);
  });
});
