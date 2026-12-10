import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { ExpenseRepository } from '../../expenses/repository';
import { FinancingRepository } from '../repository';

let testDb: TestDatabase;
let repo: FinancingRepository;

const USER_ID = 'test-user-refi';
const VEHICLE_ID = 'v-refi-1';

let expenseCounter = 0;

async function seedFinancing(id: string, originalAmount: number, isActive = true): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO vehicle_financing (id, vehicle_id, financing_type, provider, original_amount, term_months, start_date, payment_amount, is_active)
     VALUES (?, ?, 'loan', 'TestBank', ?, 60, ?, 500, ?)`,
    [id, VEHICLE_ID, originalAmount, Math.floor(Date.now() / 1000), isActive ? 1 : 0]
  );
}

async function seedFinancingPayment(amount: number, financingId: string): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id)
     VALUES (?, ?, ?, 'financial', ?, ?, 'financing', ?)`,
    [
      `exp-${++expenseCounter}`,
      VEHICLE_ID,
      USER_ID,
      Math.floor(Date.now() / 1000),
      amount,
      financingId,
    ]
  );
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new FinancingRepository(testDb.asyncDb);
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'refi@test.invalid', 'Refi User')`
  );
  await testDb.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Toyota', 'Camry', 2022)`
  );
  expenseCounter = 0;
});

afterEach(() => testDb.close());

describe('refinance after payoff resets the balance', () => {
  test('clearing the old payment source links resets the reused row to a full fresh balance', async () => {
    await seedFinancing('fin-refi', 20000);
    await seedFinancingPayment(5000, 'fin-refi');
    await seedFinancingPayment(3000, 'fin-refi');
    expect(await repo.computeBalance('fin-refi')).toBe(12000);

    const localExpenseRepo = new ExpenseRepository(testDb.asyncDb);
    const cleared = await localExpenseRepo.clearSource('financing', 'fin-refi', USER_ID);
    expect(cleared).toBe(2);

    await repo.update('fin-refi', { originalAmount: 30000, isActive: true, endDate: null });
    expect(await repo.computeBalance('fin-refi')).toBe(30000);
  });

  test('WITHOUT the source-clear, the reused row would wrongly carry the old payments (proves the dependency)', async () => {
    await seedFinancing('fin-norefi', 20000);
    await seedFinancingPayment(5000, 'fin-norefi');
    await seedFinancingPayment(3000, 'fin-norefi');

    await repo.update('fin-norefi', { originalAmount: 30000, isActive: true, endDate: null });
    expect(await repo.computeBalance('fin-norefi')).toBe(22000);
  });
});
