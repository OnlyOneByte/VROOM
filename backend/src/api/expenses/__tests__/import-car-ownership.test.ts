import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { expenses, users } from '../../../db/schema';
import { ConflictError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import type { ImportRow } from '../import-write';

const USD = { seen: 'USD', fallback: 'USD' };
const CHANGED_HANDS = 'This car changed owners or was removed while saving. Reload and try again.';
const STORED_AT = new Date('2020-01-01T00:00:00Z');

let ctx: TestApp;
let carId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  carId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function row(i: number, clientId: string, legacyClientId?: string): ImportRow {
  return {
    vehicleId: carId,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1, 12) + i * 60_000),
    expenseAmount: 1000 + i,
    description: `row ${i}`,
    clientId,
    ...(legacyClientId && { legacyClientId }),
  } as ImportRow;
}

async function storeLegacyRow(): Promise<void> {
  await appContext()
    .asyncDb.insert(expenses)
    .values({
      ...row(0, 'legacy-0'),
      id: 'stored-legacy',
      userId: ctx.user.id,
      createdAt: STORED_AT,
      updatedAt: STORED_AT,
    });
}

async function handOverTheCar(): Promise<void> {
  await appContext()
    .asyncDb.insert(users)
    .values({ id: 'next-owner', email: 'next-owner@vroom.test', displayName: 'Next' });
  await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', ['next-owner', carId]);
}

async function storedRows() {
  return ctx.sql.all<{ id: string; client_id: string; user_id: string }>(
    'SELECT id, client_id, user_id FROM expenses ORDER BY id'
  );
}

async function importFailure(rows: ImportRow[]): Promise<unknown> {
  try {
    await repos().expenses.importExpenses(rows, ctx.user.id, USD);
  } catch (error) {
    return error;
  }
  return null;
}

interface Files {
  path: string;
  mixed: () => ImportRow[];
  upgradeOnly: () => ImportRow[];
}

const FILES: Files[] = [
  {
    path: 'in one statement',
    mixed: () => [row(0, 'current-0', 'legacy-0'), row(1, 'new-1')],
    upgradeOnly: () => [row(0, 'current-0', 'legacy-0')],
  },
  {
    path: 'in the transaction path',
    mixed: () => [row(0, 'current-0', 'legacy-0'), row(1, 'new-1'), row(2, 'new-1')],
    upgradeOnly: () => [row(0, 'current-0', 'legacy-0'), row(1, 'current-0')],
  },
];

describe('an import onto a car that changed hands after the request read it', () => {
  for (const { path, mixed, upgradeOnly } of FILES) {
    test(`is refused without writing anything, ${path}`, async () => {
      await storeLegacyRow();
      await handOverTheCar();

      const error = await importFailure(mixed());

      expect(error).toBeInstanceOf(ConflictError);
      expect((error as Error).message).toBe(CHANGED_HANDS);
      expect(await storedRows()).toEqual([
        { id: 'stored-legacy', client_id: 'legacy-0', user_id: ctx.user.id },
      ]);
    });

    test(`with only legacy keys to upgrade is refused too, ${path}`, async () => {
      await storeLegacyRow();
      await handOverTheCar();

      const error = await importFailure(upgradeOnly());

      expect((error as Error | null)?.message).toBe(CHANGED_HANDS);
      expect((await storedRows()).map((stored) => stored.client_id)).toEqual(['legacy-0']);
    });
  }

  test('a file that is all duplicates still answers without writing', async () => {
    await storeLegacyRow();
    await handOverTheCar();

    expect(await repos().expenses.importExpenses([row(0, 'legacy-0')], ctx.user.id, USD)).toEqual({
      imported: 0,
      duplicates: 1,
    });
  });
});
