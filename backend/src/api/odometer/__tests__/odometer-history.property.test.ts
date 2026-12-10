import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { OdometerRepository } from '../repository';

let testDb: TestDatabase;
let repo: OdometerRepository;

const USER_ID = 'test-user-odo';
const VEHICLE_ID = 'v-odo-1';

let expenseCounter = 0;
let odometerCounter = 0;

async function seedTestData(): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'odo@test.invalid', 'Odo User')`
  );
  await testDb.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Honda', 'Civic', 2023)`
  );
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new OdometerRepository(testDb.asyncDb);
  await seedTestData();
  expenseCounter = 0;
  odometerCounter = 0;
});

afterEach(() => {
  testDb.close();
});

async function insertExpenseWithMileage(mileage: number, dateUnix: number): Promise<string> {
  const id = `exp-odo-${++expenseCounter}`;
  await testDb.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, mileage)
     VALUES ('${id}', '${VEHICLE_ID}', '${USER_ID}', 'fuel', ${dateUnix}, 50.00, ${mileage})`
  );
  return id;
}

async function insertExpenseWithoutMileage(dateUnix: number): Promise<string> {
  const id = `exp-nomile-${++expenseCounter}`;
  await testDb.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount)
     VALUES ('${id}', '${VEHICLE_ID}', '${USER_ID}', 'maintenance', ${dateUnix}, 100.00)`
  );
  return id;
}

async function insertOdometerEntry(odometer: number, dateUnix: number): Promise<string> {
  const id = `odo-${++odometerCounter}`;
  await testDb.sql.run(
    `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
     VALUES ('${id}', '${VEHICLE_ID}', '${USER_ID}', ${odometer}, ${dateUnix})`
  );
  return id;
}

const mileageArb = fc.integer({ min: 1000, max: 200000 });
const dateUnixArb = fc.integer({ min: 1600000000, max: 1750000000 });

describe('Odometer UNION query completeness and source labeling', () => {
  test('UNION returns all expense mileage + manual entries with correct source labels', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(mileageArb, dateUnixArb), { minLength: 0, maxLength: 5 }),
        fc.array(fc.tuple(mileageArb, dateUnixArb), { minLength: 0, maxLength: 5 }),
        fc.integer({ min: 0, max: 3 }),
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Property test with multiple assertions across generated data
        async (expenseMileages, manualEntries, noMileageCount) => {
          const expenseIds: string[] = [];
          const manualIds: string[] = [];

          for (const [mileage, date] of expenseMileages) {
            expenseIds.push(await insertExpenseWithMileage(mileage, date));
          }

          for (let i = 0; i < noMileageCount; i++) {
            await insertExpenseWithoutMileage(1700000000 + i);
          }

          for (const [odometer, date] of manualEntries) {
            manualIds.push(await insertOdometerEntry(odometer, date));
          }

          const expectedTotal = expenseMileages.length + manualEntries.length;

          const result = await repo.getHistory(VEHICLE_ID, USER_ID, { limit: 100, offset: 0 });

          expect(result.totalCount).toBe(expectedTotal);
          expect(result.data.length).toBe(expectedTotal);

          const expenseEntries = result.data.filter((e) => e.source === 'expense');
          const manualEntriesResult = result.data.filter((e) => e.source === 'manual');

          expect(expenseEntries.length).toBe(expenseMileages.length);
          expect(manualEntriesResult.length).toBe(manualEntries.length);

          for (const entry of expenseEntries) {
            expect(expenseIds).toContain(entry.sourceId);
          }
          for (const entry of manualEntriesResult) {
            expect(manualIds).toContain(entry.sourceId);
          }

          for (let i = 1; i < result.data.length; i++) {
            expect(result.data[i - 1].recordedAt.getTime()).toBeGreaterThanOrEqual(
              result.data[i].recordedAt.getTime()
            );
          }

          await testDb.sql.run(`DELETE FROM expenses WHERE vehicle_id = '${VEHICLE_ID}'`);
          await testDb.sql.run(`DELETE FROM odometer_entries WHERE vehicle_id = '${VEHICLE_ID}'`);
        }
      ),
      { numRuns: 30 }
    );
  });

  test('pagination returns correct subset', async () => {
    for (let i = 0; i < 5; i++) {
      await insertOdometerEntry(10000 + i * 1000, 1700000000 + i * 86400);
    }

    const page1 = await repo.getHistory(VEHICLE_ID, USER_ID, { limit: 2, offset: 0 });
    expect(page1.totalCount).toBe(5);
    expect(page1.data.length).toBe(2);

    const page2 = await repo.getHistory(VEHICLE_ID, USER_ID, { limit: 2, offset: 2 });
    expect(page2.totalCount).toBe(5);
    expect(page2.data.length).toBe(2);

    const page3 = await repo.getHistory(VEHICLE_ID, USER_ID, { limit: 2, offset: 4 });
    expect(page3.totalCount).toBe(5);
    expect(page3.data.length).toBe(1);

    const allIds = [...page1.data, ...page2.data, ...page3.data].map((e) => e.sourceId);
    expect(new Set(allIds).size).toBe(5);
  });

  test('empty history returns zero count and empty array', async () => {
    const result = await repo.getHistory(VEHICLE_ID, USER_ID);
    expect(result.totalCount).toBe(0);
    expect(result.data.length).toBe(0);
  });
});
