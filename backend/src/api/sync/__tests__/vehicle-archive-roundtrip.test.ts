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
