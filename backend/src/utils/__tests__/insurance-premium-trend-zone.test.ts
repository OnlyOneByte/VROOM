import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type AnalyticsTestDb,
  openAnalyticsTestDb,
  seedInsurancePolicy,
  seedInsuranceTermVehicle,
  seedUser,
  seedVehicle,
} from '../../api/analytics/__tests__/analytics-test-db';
import { AnalyticsRepository } from '../../api/analytics/repository';

const USER = { id: 'user-kiri', email: 'kiri@test.invalid', displayName: 'Kiri' };
const VEHICLE = { id: 'veh-kiri', userId: USER.id, make: 'Toyota', model: 'Hilux', year: 2020 };
const KIRITIMATI = 'Pacific/Kiritimati';
const OCT_1_NOON_KIRITIMATI = '2025-09-30T22:00:00.000Z';
const APR_1_NOON_KIRITIMATI = '2026-03-31T22:00:00.000Z';
const seconds = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

let testDb: AnalyticsTestDb;
let repo: AnalyticsRepository;

beforeEach(async () => {
  testDb = await openAnalyticsTestDb();
  repo = new AnalyticsRepository(testDb.asyncDb);
  await seedUser(testDb.sql, USER);
  await seedVehicle(testDb.sql, VEHICLE);
  await seedInsurancePolicy(testDb.sql, {
    id: 'pol-kiri',
    userId: USER.id,
    company: 'Kiribati Insurance',
    isActive: true,
  });
  await testDb.sql.run(
    'INSERT INTO insurance_terms (id, policy_id, start_date, end_date, total_cost) VALUES (?, ?, ?, ?, ?)',
    [
      'term-kiri',
      'pol-kiri',
      seconds(OCT_1_NOON_KIRITIMATI),
      seconds(APR_1_NOON_KIRITIMATI),
      60_000,
    ]
  );
  await seedInsuranceTermVehicle(testDb.sql, { termId: 'term-kiri', vehicleId: VEHICLE.id });
});

afterEach(() => testDb.close());

describe('insurance premium trend for a UTC+14 owner', () => {
  test('a six-month term from local Oct 1 to Apr 1 charts six equal months', async () => {
    const insurance = await repo.getInsurance(USER.id, KIRITIMATI);
    expect(insurance.monthlyPremiumTrend).toEqual([
      { month: '2025-10', premiums: 10_000 },
      { month: '2025-11', premiums: 10_000 },
      { month: '2025-12', premiums: 10_000 },
      { month: '2026-01', premiums: 10_000 },
      { month: '2026-02', premiums: 10_000 },
      { month: '2026-03', premiums: 10_000 },
    ]);
  });
});
