import { describe, expect, test } from 'bun:test';
import { type DataEnvelope, json, useTestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';

const app = useTestApp();

interface ExpenseView {
  id: string;
  expenseAmount: number;
}

async function setCurrency(code: string): Promise<void> {
  const res = await app().authed('PUT', '/api/v1/settings', { currencyUnit: code });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function storedAmounts(): Promise<number[]> {
  const rows = await app().sql.all<{ expense_amount: number | string }>(
    'SELECT expense_amount FROM expenses WHERE user_id = ? ORDER BY expense_amount',
    [app().user.id]
  );
  return rows.map((row) => Number(row.expense_amount));
}

async function createExpense(vehicleId: string, expenseAmount: number): Promise<Response> {
  return app().authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'maintenance',
    expenseAmount,
    date: '2026-03-01T00:00:00.000Z',
  });
}

describe('3-decimal currencies', () => {
  test('a BHD amount keeps all 3 decimals through create, edit and read', async () => {
    await setCurrency('BHD');
    const vehicleId = await seedVehicle(app());

    const res = await createExpense(vehicleId, 12.345);
    const created = await json<DataEnvelope<ExpenseView>>(res);
    expect(res.status, JSON.stringify(created)).toBe(201);
    expect(created.data.expenseAmount).toBe(12.345);
    expect(await storedAmounts()).toEqual([12_345]);

    const edit = await app().authed('PUT', `/api/v1/expenses/${created.data.id}`, {
      expenseAmount: 0.005,
    });
    expect(edit.status, await edit.clone().text()).toBe(200);
    expect((await json<DataEnvelope<ExpenseView>>(edit)).data.expenseAmount).toBe(0.005);
    expect(await storedAmounts()).toEqual([5]);
  });

  test('a 2-decimal currency still refuses a third decimal', async () => {
    const vehicleId = await seedVehicle(app());
    const res = await createExpense(vehicleId, 12.345);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('at most 2 decimal places');
    expect(await storedAmounts()).toEqual([]);
  });

  test('a BHD amount round-trips through CSV export and import', async () => {
    await setCurrency('BHD');
    const vehicleId = await seedVehicle(app(), { nickname: 'Daily' });
    expect((await createExpense(vehicleId, 7.125)).status).toBe(201);

    const csv = await (await app().authed('GET', '/api/v1/expenses/export')).text();
    expect(csv).toContain('7.125');
    await app().sql.run('DELETE FROM expenses WHERE user_id = ?', [app().user.id]);

    const res = await app().authed('POST', '/api/v1/expenses/import', { csv });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedAmounts()).toEqual([7125]);

    const again = await app().authed('POST', '/api/v1/expenses/import', { csv });
    expect(again.status).toBe(200);
    expect(await storedAmounts()).toEqual([7125]);
  });

  test('a BHD amount round-trips through backup and restore', async () => {
    await setCurrency('BHD');
    const vehicleId = await seedVehicle(app());
    expect((await createExpense(vehicleId, 3.999)).status).toBe(201);

    const zip = await backupService.exportAsZip(app().user.id);
    await app().sql.run('DELETE FROM expenses WHERE user_id = ?', [app().user.id]);
    const result = await restoreService.restoreFromBackup(app().user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await storedAmounts()).toEqual([3999]);
  });

  test('switching to and from a 3-decimal currency rescales stored amounts', async () => {
    const vehicleId = await seedVehicle(app());
    expect((await createExpense(vehicleId, 12.34)).status).toBe(201);

    await setCurrency('KWD');
    expect(await storedAmounts()).toEqual([12_340]);

    const res = await createExpense(vehicleId, 1.235);
    expect(res.status).toBe(201);
    expect(await storedAmounts()).toEqual([1235, 12_340]);

    await setCurrency('USD');
    expect(await storedAmounts()).toEqual([124, 1234]);

    await setCurrency('OMR');
    expect(await storedAmounts()).toEqual([1240, 12_340]);

    await setCurrency('JPY');
    expect(await storedAmounts()).toEqual([1, 12]);
  });
});
