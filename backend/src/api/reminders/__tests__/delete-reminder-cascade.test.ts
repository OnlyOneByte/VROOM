import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { oneStatementReminderWrites } from '../one-statement-writes';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function createOverdueExpenseReminder(vehicleId: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Monthly insurance premium',
    type: 'expense',
    frequency: 'monthly',
    startDate: '2024-01-15T00:00:00.000Z',
    vehicleIds: [vehicleId],
    expenseCategory: 'financial',
    expenseAmount: 125.5,
  });
  const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.reminder.id;
}

interface ExpenseRow {
  id: string;
  expense_amount: number;
  source_type: string | null;
  source_id: string | null;
}

async function expensesByIds(ids: string[]): Promise<ExpenseRow[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return (await ctx.sql.all(
    `SELECT id, expense_amount, source_type, source_id FROM expenses WHERE id IN (${placeholders})`,
    [...ids]
  )) as ExpenseRow[];
}

async function materializedExpenseIds(reminderId: string): Promise<string[]> {
  const rows = (await ctx.sql.all(
    'SELECT id FROM expenses WHERE source_type = ? AND source_id = ?',
    ['reminder', reminderId]
  )) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

describe('reminder delete cascade', () => {
  test('deleting an expense reminder keeps its materialized expenses but clears their source link', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const reminderId = await createOverdueExpenseReminder(vehicleId);

    const trigRes = await ctx.authed('POST', '/api/v1/reminders/trigger');
    expect(trigRes.status).toBe(200);
    const ids = await materializedExpenseIds(reminderId);
    expect(ids.length).toBeGreaterThanOrEqual(1);
    const countBefore = ids.length;

    const delRes = await ctx.authed('DELETE', `/api/v1/reminders/${reminderId}`);
    expect(delRes.status).toBe(200);

    const remRow = (await ctx.sql.get('SELECT id FROM reminders WHERE id = ?', [reminderId])) as {
      id: string;
    } | null;
    expect(remRow).toBeNull();

    const rows = await expensesByIds(ids);
    expect(rows.length).toBe(countBefore);
    for (const r of rows) {
      expect(r.source_type).toBeNull();
      expect(r.source_id).toBeNull();
      expect(r.expense_amount).toBe(12550);
    }

    expect(await materializedExpenseIds(reminderId)).toHaveLength(0);
  });

  test('deleting a non-expense (notification) reminder is a clean no-op on expenses', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const res = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Oil change',
      type: 'notification',
      frequency: 'monthly',
      startDate: '2024-01-15T00:00:00.000Z',
      vehicleIds: [vehicleId],
    });
    const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    const reminderId = body.data.reminder.id;

    const delRes = await ctx.authed('DELETE', `/api/v1/reminders/${reminderId}`);
    expect(delRes.status).toBe(200);

    expect(await materializedExpenseIds(reminderId)).toHaveLength(0);
  });

  test('a delete that loses a race with an edit leaves the expenses linked', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const reminderId = await createOverdueExpenseReminder(vehicleId);
    expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
    const ids = await materializedExpenseIds(reminderId);
    expect(ids.length).toBeGreaterThanOrEqual(1);
    const row = (await ctx.sql.get('SELECT user_id FROM reminders WHERE id = ?', [reminderId])) as {
      user_id: string;
    };
    const opened = await repos().reminders.findByIdAndUserId(reminderId, row.user_id);
    const seen = opened?.reminder.updatedAt as Date;
    const edited = await ctx.authed('PUT', `/api/v1/reminders/${reminderId}`, { name: 'Renamed' });
    expect(edited.status).toBe(200);

    const deletion = repos().reminders.deleteOwned(reminderId, row.user_id, seen, (tx) =>
      repos().expenses.clearSource('reminder', reminderId, row.user_id, tx)
    );
    await expect(deletion).rejects.toMatchObject({ code: 'REMINDER_CHANGED' });

    expect(await materializedExpenseIds(reminderId)).toEqual(ids);
  });

  test('a failure clearing the source link in the transaction path fails the delete and keeps the reminder', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const reminderId = await createOverdueExpenseReminder(vehicleId);
    const transactionPath = spyOn(oneStatementReminderWrites, 'applies').mockReturnValue(false);
    const spy = spyOn(repos().expenses, 'clearSource').mockRejectedValue(
      new Error('connection lost')
    );

    try {
      const delRes = await ctx.authed('DELETE', `/api/v1/reminders/${reminderId}`);
      expect(delRes.status).toBeGreaterThanOrEqual(500);
    } finally {
      spy.mockRestore();
      transactionPath.mockRestore();
    }

    const remRow = await ctx.sql.get('SELECT id FROM reminders WHERE id = ?', [reminderId]);
    expect(remRow).not.toBeNull();
  });

  test('a database failure unlinking the expenses fails the delete and keeps the reminder and its links', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const reminderId = await createOverdueExpenseReminder(vehicleId);
    expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
    const ids = await materializedExpenseIds(reminderId);
    expect(ids.length).toBeGreaterThanOrEqual(1);
    await refuseUnlinking();
    const transactionPath = spyOn(repos().reminders, 'deleteOwned');
    try {
      const delRes = await ctx.authed('DELETE', `/api/v1/reminders/${reminderId}`);
      expect(delRes.status).toBeGreaterThanOrEqual(500);
      expect(transactionPath).toHaveBeenCalledTimes(ON_POSTGRES ? 0 : 1);
    } finally {
      transactionPath.mockRestore();
      await allowUnlinking();
    }
    expect(await ctx.sql.get('SELECT id FROM reminders WHERE id = ?', [reminderId])).not.toBeNull();
    expect(await materializedExpenseIds(reminderId)).toEqual(ids);
  });
});

async function refuseUnlinking(): Promise<void> {
  if (ON_POSTGRES) {
    await ctx.sql.run(
      "CREATE FUNCTION refuse_unlink() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'unlink refused'; END $$"
    );
    await ctx.sql.run(
      'CREATE TRIGGER refuse_unlink BEFORE UPDATE ON expenses FOR EACH ROW WHEN (OLD.source_id IS NOT NULL AND NEW.source_id IS NULL) EXECUTE FUNCTION refuse_unlink()'
    );
    return;
  }
  await ctx.sql.run(
    "CREATE TRIGGER refuse_unlink BEFORE UPDATE OF source_id ON expenses WHEN OLD.source_id IS NOT NULL AND NEW.source_id IS NULL BEGIN SELECT RAISE(ABORT, 'unlink refused'); END"
  );
}

async function allowUnlinking(): Promise<void> {
  if (ON_POSTGRES) {
    await ctx.sql.run('DROP TRIGGER IF EXISTS refuse_unlink ON expenses');
    await ctx.sql.run('DROP FUNCTION IF EXISTS refuse_unlink()');
    return;
  }
  await ctx.sql.run('DROP TRIGGER IF EXISTS refuse_unlink');
}
