import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ValidationError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { BACKUP_CHECK_REASONS } from '../backup';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, 'veh-1');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedPhoto(id: string, mimeType: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size, is_cover, sort_order, created_at)
     VALUES (?, ?, 'vehicle', 'veh-1', 'photo.bin', ?, 1024, FALSE, 0, 0)`,
    [id, ctx.user.id, mimeType]
  );
}

async function photoIds(): Promise<string[]> {
  const rows = (await ctx.sql.all('SELECT id FROM photos ORDER BY id')) as { id: string }[];
  return rows.map((row) => row.id);
}

async function vehicleCount(): Promise<number> {
  const row = (await ctx.sql.get('SELECT COUNT(*) AS n FROM vehicles')) as { n: number | string };
  return Number(row.n);
}

async function exportZip(): Promise<Buffer> {
  const { backupService } = await import('../backup');
  return backupService.exportAsZip(ctx.user.id);
}

async function refusal(zip: Buffer, mode: 'replace' | 'merge'): Promise<ValidationError> {
  const { restoreService } = await import('../restore');
  const outcome = await restoreService.restoreFromBackup(ctx.user.id, zip, mode).then(
    (result) => result,
    (error: unknown) => error
  );
  expect(outcome).toBeInstanceOf(ValidationError);
  return outcome as ValidationError;
}

describe('restore checks the type of each photo row', () => {
  for (const mimeType of ['text/html', 'text/javascript']) {
    test(`a merge restore with a ${mimeType} photo row is refused and writes nothing`, async () => {
      await seedPhoto('p-kept', 'image/jpeg');
      await seedPhoto('p-other', mimeType);
      const zip = await exportZip();
      await ctx.sql.run("DELETE FROM photos WHERE id = 'p-other'");

      const error = await refusal(zip, 'merge');

      expect(error.message).toBe('Backup validation failed');
      const details = error.details as string[];
      expect(details[0]).toBe(BACKUP_CHECK_REASONS.zip.rows);
      expect(details).toContain(
        `photos[p-other]: mimeType "${mimeType}" is not an allowed photo type`
      );
      expect(await photoIds()).toEqual(['p-kept']);
      expect(await vehicleCount()).toBe(1);
    });

    test(`a replace restore with a ${mimeType} photo row is refused and keeps the current data`, async () => {
      await seedPhoto('p-other', mimeType);
      const zip = await exportZip();
      await ctx.sql.run("DELETE FROM photos WHERE id = 'p-other'");
      await seedPhoto('p-current', 'image/png');

      const error = await refusal(zip, 'replace');

      expect((error.details as string[])[0]).toBe(BACKUP_CHECK_REASONS.zip.rows);
      expect(await photoIds()).toEqual(['p-current']);
      expect(await vehicleCount()).toBe(1);
    });
  }

  test('a Sheets restore with a text/html photo row is refused and writes nothing', async () => {
    await seedPhoto('p-other', 'text/html');
    const { backupService } = await import('../backup');
    const sheet = await backupService.parseZipBackup(await exportZip());
    await ctx.sql.run("DELETE FROM photos WHERE id = 'p-other'");
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES ('prov-sheets', ?, 'storage', 'google-drive', 'Drive', 'x', 'active')`,
      [ctx.user.id]
    );
    await ctx.sql.run(
      `INSERT INTO user_preferences (user_id, backup_config) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET backup_config = excluded.backup_config`,
      [
        ctx.user.id,
        JSON.stringify({ providers: { 'prov-sheets': { sheetsSpreadsheetId: 'sheet-1' } } }),
      ]
    );
    const sheetsModule = await import('../../providers/services/google-sheets-service');
    const spy = spyOn(sheetsModule, 'createSheetsServiceForProvider').mockResolvedValue({
      readSpreadsheetData: async () => sheet,
    } as never);
    try {
      const { restoreService } = await import('../restore');
      const outcome = await restoreService
        .restoreFromSheets(ctx.user.id, 'prov-sheets', 'merge')
        .then(
          (result) => result,
          (error: unknown) => error
        );
      expect(outcome).toBeInstanceOf(ValidationError);
      const details = (outcome as ValidationError).details as string[];
      expect(details[0]).toBe(BACKUP_CHECK_REASONS.sheets.rows);
      expect(details).toContain(
        'photos[p-other]: mimeType "text/html" is not an allowed photo type'
      );
      expect(await photoIds()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test('a backup whose photo rows all have allowed types restores them', async () => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    for (const [index, mimeType] of allowed.entries()) await seedPhoto(`p-${index}`, mimeType);
    const zip = await exportZip();
    await ctx.sql.run('DELETE FROM photos');

    const { restoreService } = await import('../restore');
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'merge');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await photoIds()).toEqual(['p-0', 'p-1', 'p-2', 'p-3']);
  });
});
