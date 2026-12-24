import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { ZipArchive } from '../../../test-helpers/zip-archive';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function expenseAmountCents(id: string): Promise<number | undefined> {
  const row = (await ctx.sql.get('SELECT expense_amount FROM expenses WHERE id = ?', [id])) as {
    expense_amount: number;
  } | null;
  return row?.expense_amount;
}

function buildBackupZip(version: string, expenseAmountCell: string): Buffer {
  const userId = ctx.user.id;
  const vehicleId = 'v_t2';
  const expenseId = 'e_t2';
  const zip = new ZipArchive();
  zip.addFile(
    'metadata.json',
    Buffer.from(JSON.stringify({ version, timestamp: new Date(0).toISOString(), userId }), 'utf-8')
  );
  zip.addFile(
    'vehicles.csv',
    Buffer.from(
      `id,userId,make,model,year\n"${vehicleId}","${userId}","Toyota","Camry","2022"\n`,
      'utf-8'
    )
  );
  zip.addFile(
    'expenses.csv',
    Buffer.from(
      `id,vehicleId,userId,category,date,expenseAmount\n"${expenseId}","${vehicleId}","${userId}","fuel","${new Date(1700000000000).toISOString()}","${expenseAmountCell}"\n`,
      'utf-8'
    )
  );
  for (const f of ['vehicle_financing.csv', 'insurance_policies.csv']) {
    zip.addFile(f, Buffer.from('id\n', 'utf-8'));
  }
  return zip.toBuffer();
}

describe('backup version bump and restore shim', () => {
  test('a new 2.0.0 cents backup round-trips with exact integer-cents equality', async () => {
    const { backupService } = await import('../backup');
    const { restoreService } = await import('../restore');

    const veh = await ctx.authed('POST', '/api/v1/vehicles', {
      make: 'Toyota',
      model: 'Camry',
      year: 2022,
    });
    const vehicle = (await veh.json()) as { data: { id: string } };
    expect(veh.status, JSON.stringify(vehicle)).toBe(201);

    const expenseId = 'e_t2_roundtrip';
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES (?, ?, ?, 'fuel', 1700000000, 4550)`,
      [expenseId, vehicle.data.id, ctx.user.id]
    );
    expect(await expenseAmountCents(expenseId)).toBe(4550);

    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(await expenseAmountCents(expenseId)).toBe(4550);
  });

  test('a PRE-CENTS 1.0.0 dollar backup is ×100-shimmed to cents on restore (12.34 → 1234)', async () => {
    const { restoreService } = await import('../restore');
    const zip = buildBackupZip('1.0.0', '12.34');
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    expect(await expenseAmountCents('e_t2')).toBe(1234);
  });

  test('the shim handles a binary-float edge dollar value (19.99 → 1999, not 1998)', async () => {
    const { restoreService } = await import('../restore');
    const zip = buildBackupZip('1.0.0', '19.99');
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await expenseAmountCents('e_t2')).toBe(1999);
  });

  test('a future-version backup is rejected', async () => {
    const { restoreService } = await import('../restore');
    const zip = buildBackupZip('4.2.0', '12.34');
    let thrown: unknown;
    try {
      await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    const details = (thrown as { details?: string[] }).details ?? [];
    expect(details.some((d) => /version/i.test(d))).toBe(true);
    expect(await expenseAmountCents('e_t2')).toBeUndefined();
  });

  test('backupVersionError accepts older and same-minor versions and refuses newer ones', async () => {
    const { backupVersionError } = await import('../backup');
    expect(backupVersionError('1.0.0')).toBeNull();
    expect(backupVersionError('1.5.2')).toBeNull();
    expect(backupVersionError('2.0.0')).toBeNull();
    expect(backupVersionError('2.0.7')).toBeNull();
    expect(backupVersionError('2.1.0')).toBeNull();
    expect(backupVersionError('3.0.0')).toBeNull();
    expect(backupVersionError('3.0.9')).toBeNull();
    expect(backupVersionError('3.1.0')).toBeNull();
    expect(backupVersionError('3.2.0')).toBeNull();
    expect(backupVersionError('3.2.9')).toBeNull();
    expect(backupVersionError('3.3.0')).toBeNull();
    expect(backupVersionError('3.3.9')).toBeNull();
    expect(backupVersionError('3.4.0')).toBeNull();
    expect(backupVersionError('4.0.0')).toBeNull();
    expect(backupVersionError('4.0.9')).toBeNull();
    expect(backupVersionError('4.1.0')).toBeNull();
    expect(backupVersionError('4.1.9')).toBeNull();
    expect(backupVersionError('4.2.0')).toMatch(/newer version of VROOM/);
    expect(backupVersionError('5.0.0')).toMatch(/newer version of VROOM/);
    expect(backupVersionError(undefined)).toMatch(/not a version number/);
    expect(backupVersionError('latest')).toMatch(/not a version number/);
  });

  test('upgradeBackupTables runs the pre-cents step only for backups older than 2.0.0', async () => {
    const { upgradeBackupTables } = await import('../backup');
    const tables = { expenses: [{ id: 'e1', expenseAmount: '12.34' }] };
    expect(upgradeBackupTables('1.9.9', tables).expenses[0].expenseAmount).toBeCloseTo(1234);
    expect(upgradeBackupTables('2.0.0', tables).expenses[0].expenseAmount).toBe('12.34');
    expect(upgradeBackupTables('3.0.0', tables).expenses[0].expenseAmount).toBe('12.34');
  });
});
