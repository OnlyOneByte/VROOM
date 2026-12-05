import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AnalyticsRepository } from '../repository';
import {
  type AnalyticsTestDb,
  openAnalyticsTestDb,
  seedExpense,
  seedUser,
  seedVehicle,
} from './analytics-test-db';
import { yearToRange } from './analytics-test-generators';

const USER = { id: 'tie-user', email: 'tie@test.invalid', displayName: 'Tie' };
const CAR = { id: 'tie-car', userId: USER.id, make: 'Make', model: 'Model', year: 2020 };
const SAME_DAY = new Date('2022-01-02T00:00:00.000Z');

let testDb: AnalyticsTestDb;

beforeEach(async () => {
  testDb = await openAnalyticsTestDb();
  await seedUser(testDb.sql, USER);
  await seedVehicle(testDb.sql, CAR);
  for (const [id, fuelType] of [
    ['tie-b', 'Premium'],
    ['tie-a', 'Regular'],
  ] as const) {
    await seedExpense(testDb.sql, {
      id,
      vehicleId: CAR.id,
      userId: USER.id,
      category: 'fuel',
      expenseAmount: 4000,
      date: SAME_DAY,
      mileage: 12_000,
      volume: 10,
      fuelType,
      missedFillup: false,
    });
  }
});

afterEach(() => testDb.close());

describe('fill-ups on the same day and mileage come back in id order', () => {
  test('in fuel stats, the advanced view and the summary alike', async () => {
    const repo = new AnalyticsRepository(testDb.asyncDb);
    const range = yearToRange(2022);
    const [summary, fuelStats, fuelAdvanced] = await Promise.all([
      repo.getSummary(USER.id, range),
      repo.getFuelStats(USER.id, range),
      repo.getFuelAdvanced(USER.id, range),
    ]);
    const types = (history: { fuelType: string }[]) => history.map((h) => h.fuelType);
    expect(types(fuelStats.gasPriceHistory)).toEqual(['Regular', 'Premium']);
    expect(types(summary.fuelStats.gasPriceHistory)).toEqual(['Regular', 'Premium']);
    expect(summary.fuelStats).toEqual(fuelStats);
    expect(summary.fuelAdvanced).toEqual(fuelAdvanced);
  });
});
