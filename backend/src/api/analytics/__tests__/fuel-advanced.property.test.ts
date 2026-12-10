import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { EXPENSE_CATEGORIES } from '../../../db/types';
import { AnalyticsRepository } from '../repository';
import {
  type AnalyticsTestDb,
  openAnalyticsTestDb,
  seedExpense,
  seedUser,
  seedVehicle,
} from './analytics-test-db';
import { type TestExpense, type TestVehicle, yearToRange } from './analytics-test-generators';

let testDb: AnalyticsTestDb;
let repo: AnalyticsRepository;

beforeEach(async () => {
  testDb = await openAnalyticsTestDb();
  repo = new AnalyticsRepository(testDb.asyncDb);
});

afterEach(() => {
  testDb.close();
});

const CATEGORIES = EXPENSE_CATEGORIES;

async function resetDb(): Promise<void> {
  testDb.close();
  testDb = await openAnalyticsTestDb();
  repo = new AnalyticsRepository(testDb.asyncDb);
}

async function seedDefaultUserAndVehicle(): Promise<TestVehicle> {
  const user = { id: 'user-1', email: 'test@test.invalid', displayName: 'Test' };
  await seedUser(testDb.sql, user);
  const vehicle: TestVehicle = {
    id: 'vehicle-user-1-0',
    userId: 'user-1',
    make: 'Toyota',
    model: 'Camry',
    year: 2022,
  };
  await seedVehicle(testDb.sql, vehicle);
  return vehicle;
}

async function seedMultipleVehicles(count: number): Promise<TestVehicle[]> {
  const user = { id: 'user-1', email: 'test@test.invalid', displayName: 'Test' };
  await seedUser(testDb.sql, user);
  const result: TestVehicle[] = [];
  for (let v = 0; v < count; v++) {
    const vehicle: TestVehicle = {
      id: `vehicle-user-1-${v}`,
      userId: 'user-1',
      make: 'Toyota',
      model: `Model${v}`,
      year: 2022,
    };
    await seedVehicle(testDb.sql, vehicle);
    result.push(vehicle);
  }
  return result;
}

async function seedMixedExpenses(vehicleList: TestVehicle[], perVehicle: number): Promise<void> {
  let idx = 0;
  for (const vehicle of vehicleList) {
    for (let i = 0; i < perVehicle; i++) {
      const cat = CATEGORIES[i % CATEGORIES.length];
      const expense: TestExpense = {
        id: `exp-${idx++}`,
        vehicleId: vehicle.id,
        category: cat,
        expenseAmount: 20 + i * 15,
        date: new Date(2024, i % 12, 10 + (i % 15)),
        mileage: cat === 'fuel' ? 10000 + i * 300 : null,
        volume: cat === 'fuel' ? 8 + (i % 10) : null,
        fuelType: cat === 'fuel' ? 'Regular' : null,
        missedFillup: false,
      };
      await seedExpense(testDb.sql, expense);
    }
  }
}

function assertScoreBounded(value: number): void {
  expect(value).toBeGreaterThanOrEqual(10);
  expect(value).toBeLessThanOrEqual(100);
}

describe('Maintenance timeline status assignment', () => {
  test('status is overdue when daysRemaining < 0, warning when 0-29, good when >= 30', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 30, max: 365 }),
        async (serviceCount, daysBetween) => {
          await resetDb();
          const vehicle = await seedDefaultUserAndVehicle();

          const now = new Date();
          for (let i = 0; i < serviceCount; i++) {
            const expenseDate = new Date(
              now.getTime() - (serviceCount - i) * daysBetween * 24 * 60 * 60 * 1000
            );
            const expense: TestExpense = {
              id: `maint-${i}`,
              vehicleId: vehicle.id,
              category: 'maintenance',
              expenseAmount: 100,
              date: expenseDate,
              mileage: 10000 + i * 5000,
              volume: null,
              fuelType: null,
              missedFillup: false,
            };
            await seedExpense(testDb.sql, expense);
          }

          const result = await repo.getFuelAdvanced('user-1', yearToRange(now.getFullYear()));

          for (const item of result.maintenanceTimeline) {
            if (item.daysRemaining < 0) {
              expect(item.status).toBe('overdue');
            } else if (item.daysRemaining < 30) {
              expect(item.status).toBe('warning');
            } else {
              expect(item.status).toBe('good');
            }
          }
        }
      ),
      { numRuns: 100 }
    );
  });
});

describe('All computed scores bounded [10, 100]', () => {
  test('all vehicle radar scores are between 10 and 100 inclusive', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 8 }),
        async (vehicleCount, expensesPerVehicle) => {
          await resetDb();
          const vehicleList = await seedMultipleVehicles(vehicleCount);
          await seedMixedExpenses(vehicleList, expensesPerVehicle);

          const result = await repo.getFuelAdvanced('user-1', yearToRange(2024));

          for (const radar of result.vehicleRadar) {
            if (radar.fuelEfficiency !== null) assertScoreBounded(radar.fuelEfficiency);
            assertScoreBounded(radar.maintenanceCost);
            assertScoreBounded(radar.reliability);
            assertScoreBounded(radar.annualCost);
            assertScoreBounded(radar.mileage);
          }
        }
      ),
      { numRuns: 100 }
    );
  });
});

describe('Fillup interval bucketing completeness', () => {
  test('sum of bucket counts equals number of consecutive date gaps', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 15 }), async (expenseCount) => {
        await resetDb();
        const vehicle = await seedDefaultUserAndVehicle();

        for (let i = 0; i < expenseCount; i++) {
          const expense: TestExpense = {
            id: `fuel-${i}`,
            vehicleId: vehicle.id,
            category: 'fuel',
            expenseAmount: 40 + i,
            date: new Date(2024, 0, 2 + i * 3),
            mileage: 10000 + i * 300,
            volume: 10,
            fuelType: 'Regular',
            missedFillup: false,
          };
          await seedExpense(testDb.sql, expense);
        }

        const result = await repo.getFuelAdvanced('user-1', yearToRange(2024));

        const totalBucketCount = result.fillupIntervals.reduce(
          (sum, bucket) => sum + bucket.count,
          0
        );
        expect(totalBucketCount).toBe(expenseCount - 1);
      }),
      { numRuns: 100 }
    );
  });
});

async function seedCategorizedExpenses(vehicleId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const cat = CATEGORIES[i % CATEGORIES.length];
    const expense: TestExpense = {
      id: `exp-${i}`,
      vehicleId,
      category: cat,
      expenseAmount: 50 + i * 10,
      date: new Date(2024, i % 12, 10),
      mileage: cat === 'fuel' ? 10000 + i * 300 : null,
      volume: cat === 'fuel' ? 10 : null,
      fuelType: cat === 'fuel' ? 'Regular' : null,
      missedFillup: false,
    };
    await seedExpense(testDb.sql, expense);
  }
}

describe('Heatmap uses valid expense categories', () => {
  test('every heatmap entry has exactly the EXPENSE_CATEGORIES keys', async () => {
    const expectedKeys = ['month', ...EXPENSE_CATEGORIES].sort();

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (expenseCount) => {
        await resetDb();
        const vehicle = await seedDefaultUserAndVehicle();
        await seedCategorizedExpenses(vehicle.id, expenseCount);

        const result = await repo.getFuelAdvanced('user-1', yearToRange(2024));

        for (const entry of result.monthlyCostHeatmap) {
          expect(Object.keys(entry).sort()).toEqual(expectedKeys);
          for (const cat of CATEGORIES) {
            expect(entry[cat]).toBeGreaterThanOrEqual(0);
          }
        }
      }),
      { numRuns: 100 }
    );
  });
});
