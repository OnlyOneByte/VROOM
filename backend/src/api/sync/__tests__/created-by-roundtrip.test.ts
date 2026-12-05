import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface ExpenseRowDb {
  id: string;
  user_id: string;
  created_by: string | null;
  expense_amount: number;
}

async function expenseRow(id: string): Promise<ExpenseRowDb> {
  return (await ctx.sql.get(
    'SELECT id, user_id, created_by, expense_amount FROM expenses WHERE id = ?',
    [id]
  )) as ExpenseRowDb;
}

async function roundTrip(): Promise<void> {
  const { backupService } = await import('../backup');
  const { restoreService } = await import('../restore');
  const zip = await backupService.exportAsZip(ctx.user.id);
  const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
  expect(result.success, JSON.stringify(result)).toBe(true);
}

describe('backup → restore round-trip preserves expenses.created_by', () => {
  test('an editor-authored shared expense keeps userId=OWNER AND created_by=editor (still a member) across the round-trip', async () => {
    const db = (await import('../../../app-context')).appContext().asyncDb;
    const schema = await import('../../../db/schema');
    const editorId = 'editor-author-rt';
    await db
      .insert(schema.users)
      .values({ id: editorId, email: 'editor-rt@test.invalid', displayName: 'Editor RT' });

    const vehicleId = await seedVehicle(ctx, { make: 'Subaru', model: 'Outback', year: 2022 });
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES (?, ?, ?, ?, 'editor', 'accepted')",
      [`share-${editorId}`, vehicleId, ctx.user.id, editorId]
    );

    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, category, date, expense_amount, user_id, created_by, missed_fillup)
       VALUES ('exp-shared-rt', ?, 'maintenance', 1700000000, 4200, ?, ?, FALSE)`,
      [vehicleId, ctx.user.id, editorId]
    );

    await roundTrip();

    const r = await expenseRow('exp-shared-rt');
    expect(r, 'the shared expense survived the round-trip').toBeTruthy();
    expect(r.user_id, 'userId stays the OWNER (rides the owner backup)').toBe(ctx.user.id);
    expect(r.created_by, 'created_by (the editor author) survives byte-for-byte').toBe(editorId);
    expect(r.expense_amount, 'money cents intact alongside the provenance column').toBe(4200);
  });

  test('an owner-self expense keeps created_by NULL (not coerced to empty string or 0)', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });

    const res = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'misc',
      expenseAmount: 15,
      date: '2024-06-01T00:00:00.000Z',
    });
    const created = (await res.json()) as { data: { id: string } };
    expect(res.status, JSON.stringify(created)).toBe(201);
    const id = created.data.id;
    expect((await expenseRow(id)).created_by, 'owner-self create is NULL before backup').toBeNull();

    await roundTrip();

    const r = await expenseRow(id);
    expect(r, 'the owner-self expense survived the round-trip').toBeTruthy();
    expect(r.user_id).toBe(ctx.user.id);
    expect(r.created_by, 'a NULL created_by stays NULL (not "" or 0) through coerceRow').toBeNull();
  });
});
