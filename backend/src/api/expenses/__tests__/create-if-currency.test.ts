import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Expense, NewExpense } from '../../../db/schema';
import { expenses } from '../../../db/schema';
import { countStatements } from '../../../db/statement-count';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { ExpenseRepository } from '../repository';

let testDb: TestDatabase;
let repo: ExpenseRepository;

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new ExpenseRepository(testDb.asyncDb);
  await testDb.sql.run(
    "INSERT INTO users (id, email, display_name) VALUES ('owner', 'o@test.invalid', 'O'), ('member', 'm@test.invalid', 'M')"
  );
  await testDb.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('car', 'owner', 'Toyota', 'Camry', 2022)"
  );
});
afterEach(() => testDb.close());

const full = (overrides: Partial<NewExpense>): NewExpense =>
  ({
    vehicleId: 'car',
    userId: 'owner',
    category: 'fuel',
    tags: ['work', 'trip'],
    date: new Date('2026-01-15T10:30:00Z'),
    mileage: 12345,
    description: 'Fill-up',
    location: 'Station',
    expenseAmount: 4250,
    volume: 40.5,
    fuelType: 'regular',
    isFinancial: false,
    createdBy: 'member',
    ...overrides,
  }) as NewExpense;

const comparable = (row: Expense) => {
  const { id: _id, clientId: _clientId, createdAt: _c, updatedAt: _u, ...rest } = row;
  return rest;
};

const rows = () => testDb.asyncDb.select().from(expenses);

describe('the one-statement expense insert', () => {
  test('stores the same row as the transaction path, in one statement', async () => {
    const viaTransaction = await repo.createIdempotent(full({ clientId: 'a' }));
    const { result: direct, statements } = await countStatements(() =>
      repo.createIfCurrency(full({ clientId: 'b' }), 'USD', 'USD')
    );
    expect(statements).toBe(1);
    if (!direct) throw new Error('expected a row');
    expect(comparable(direct)).toEqual(comparable(viaTransaction));
    const stored = (await rows()).find((row) => row.id === direct.id) as Expense;
    expect(stored).toEqual(direct);
    expect(direct.clientId).toBe('b');
    expect(direct.createdAt).toBeInstanceOf(Date);
  });

  test('writes nothing when the owner currency is no longer the one seen', async () => {
    await testDb.sql.run(
      "INSERT INTO user_preferences (user_id, currency_unit) VALUES ('owner', 'JPY')"
    );
    expect(await repo.createIfCurrency(full({ clientId: 'c' }), 'USD', 'USD')).toBeNull();
    expect(await rows()).toEqual([]);
    expect(await repo.createIfCurrency(full({ clientId: 'c' }), 'JPY', 'USD')).not.toBeNull();
  });

  test('an owner without preferences counts as the default currency', async () => {
    expect(await repo.createIfCurrency(full({ clientId: 'd' }), 'EUR', 'USD')).toBeNull();
    expect(await repo.createIfCurrency(full({ clientId: 'd' }), 'USD', 'USD')).not.toBeNull();
  });

  test('a repeated client id writes nothing and leaves the first row', async () => {
    const first = await repo.createIfCurrency(full({ clientId: 'e' }), 'USD', 'USD');
    expect(
      await repo.createIfCurrency(full({ clientId: 'e', expenseAmount: 1 }), 'USD', 'USD')
    ).toBeNull();
    expect((await rows()).map((row) => [row.id, row.expenseAmount])).toEqual([
      [first?.id as string, 4250],
    ]);
  });
});
