import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedReminders(): Promise<void> {
  const vehicleId = await seedVehicle(ctx, { make: 'Mazda', model: 'CX-5', year: 2020 });
  for (const [name, timeZone] of [
    ['Auckland', 'Pacific/Auckland'],
    ['Los Angeles', 'America/Los_Angeles'],
  ] as const) {
    const res = await ctx.authed('POST', '/api/v1/reminders', {
      name,
      type: 'notification',
      frequency: 'monthly',
      startDate: '2027-01-31',
      timeZone,
      vehicleIds: [vehicleId],
    });
    expect(res.status).toBe(201);
  }
  await ctx.sql.run("UPDATE reminders SET time_zone = NULL WHERE name = 'Los Angeles'");
}

async function zones(): Promise<Array<{ name: string; time_zone: string | null }>> {
  return (await ctx.sql.all('SELECT name, time_zone FROM reminders ORDER BY name')) as Array<{
    name: string;
    time_zone: string | null;
  }>;
}

const EXPECTED = [
  { name: 'Auckland', time_zone: 'Pacific/Auckland' },
  { name: 'Los Angeles', time_zone: null },
];

describe("a reminder's time zone survives backup and restore", () => {
  test('a ZIP backup round-trips it, including an empty one', async () => {
    await seedReminders();
    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ctx.sql.run("UPDATE reminders SET time_zone = 'Europe/Berlin'");

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await zones()).toEqual(EXPECTED);
  });

  test('a Google Sheets mirror round-trips it', async () => {
    await seedReminders();
    const { FakeGoogleStore, makeFakeSheetsClients } = await import(
      '../../../test-helpers/fake-google-clients'
    );
    const sheetsModule = await import('../../providers/services/google-sheets-service');
    const svc = new sheetsModule.GoogleSheetsService(
      'fake-refresh-token',
      makeFakeSheetsClients(new FakeGoogleStore())
    );
    const info = await svc.createOrUpdateVroomSpreadsheet(ctx.user.id, 'VROOM', 'Owner');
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
        JSON.stringify({ providers: { 'prov-sheets': { sheetsSpreadsheetId: info.id } } }),
      ]
    );
    await ctx.sql.run("UPDATE reminders SET time_zone = 'Europe/Berlin'");

    const spy = spyOn(sheetsModule, 'createSheetsServiceForProvider').mockResolvedValue(svc);
    try {
      const { restoreService } = await import('../restore');
      const result = await restoreService.restoreFromSheets(ctx.user.id, 'prov-sheets', 'replace');
      expect(result.success, JSON.stringify(result)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await zones()).toEqual(EXPECTED);
  });
});
