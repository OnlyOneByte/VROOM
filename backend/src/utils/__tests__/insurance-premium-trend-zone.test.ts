import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  type AnalyticsTestDb,
  openAnalyticsTestDb,
  seedInsurancePolicy,
  seedInsuranceTermVehicle,
  seedUser,
  seedVehicle,
} from '../../api/analytics/__tests__/analytics-test-db';
import { AnalyticsRepository } from '../../api/analytics/repository';
import { pinProcessTimeZone } from './pin-process-time-zone';

const KIRITIMATI = 'Pacific/Kiritimati';
const seconds = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

interface SeededTerm {
  owner: string;
  ownerZone: string | null;
  startDate: string;
  endDate: string;
  totalCost: number | null;
  monthlyCost: number | null;
}

let testDb: AnalyticsTestDb;
let repo: AnalyticsRepository;

pinProcessTimeZone('Pacific/Auckland');

beforeEach(async () => {
  testDb = await openAnalyticsTestDb();
  repo = new AnalyticsRepository(testDb.asyncDb);
});

afterEach(() => {
  setSystemTime();
  return testDb.close();
});

async function seedTerm(term: SeededTerm): Promise<void> {
  const id = term.owner;
  await seedUser(testDb.sql, { id, email: `${id}@test.invalid`, displayName: id });
  if (term.ownerZone) {
    await testDb.sql.run('UPDATE users SET time_zone = ? WHERE id = ?', [term.ownerZone, id]);
  }
  await seedVehicle(testDb.sql, {
    id: `veh-${id}`,
    userId: id,
    make: 'Toyota',
    model: 'Hilux',
    year: 2020,
  });
  await seedInsurancePolicy(testDb.sql, {
    id: `pol-${id}`,
    userId: id,
    company: 'Island Mutual',
    isActive: true,
  });
  await testDb.sql.run(
    'INSERT INTO insurance_terms (id, policy_id, start_date, end_date, total_cost, monthly_cost) VALUES (?, ?, ?, ?, ?, ?)',
    [
      `term-${id}`,
      `pol-${id}`,
      seconds(term.startDate),
      seconds(term.endDate),
      term.totalCost,
      term.monthlyCost,
    ]
  );
  await seedInsuranceTermVehicle(testDb.sql, { termId: `term-${id}`, vehicleId: `veh-${id}` });
}

const KIRITIMATI_SIX_MONTHS: SeededTerm = {
  owner: 'kiri',
  ownerZone: KIRITIMATI,
  startDate: '2025-09-30T22:00:00.000Z',
  endDate: '2026-03-31T22:00:00.000Z',
  totalCost: 60_000,
  monthlyCost: null,
};

function premiums(trend: Array<{ premiums: number }>): number[] {
  return trend.map((point) => point.premiums);
}

describe('insurance analytics bill a term in its owner calendar', () => {
  test('a UTC+14 owner six-month term from local Oct 1 to Apr 1 charts six equal months', async () => {
    await seedTerm(KIRITIMATI_SIX_MONTHS);
    const insurance = await repo.getInsurance('kiri', KIRITIMATI);
    expect(insurance.monthlyPremiumTrend).toEqual([
      { month: '2025-10', premiums: 10_000 },
      { month: '2025-11', premiums: 10_000 },
      { month: '2025-12', premiums: 10_000 },
      { month: '2026-01', premiums: 10_000 },
      { month: '2026-02', premiums: 10_000 },
      { month: '2026-03', premiums: 10_000 },
    ]);
  });

  test('the viewer zone moves the month labels but not the billed months', async () => {
    await seedTerm(KIRITIMATI_SIX_MONTHS);
    for (const viewer of ['UTC', 'America/Los_Angeles', 'Pacific/Auckland']) {
      const insurance = await repo.getInsurance('kiri', viewer);
      expect(premiums(insurance.monthlyPremiumTrend), viewer).toEqual(Array(6).fill(10_000));
    }
  });

  test('the current-term summary uses the owner calendar', async () => {
    await seedTerm(KIRITIMATI_SIX_MONTHS);
    setSystemTime(new Date('2026-01-15T00:00:00.000Z'));
    const insurance = await repo.getInsurance('kiri', KIRITIMATI);
    expect(insurance.summary.totalMonthlyPremiums).toBe(10_000);
    expect(insurance.summary.totalAnnualPremiums).toBe(120_000);
    expect(insurance.vehicleDetails.map((v) => v.monthlyPremium)).toEqual([10_000]);
  });

  test('a UTC owner one-month term stays one month for a UTC+14 viewer', async () => {
    await seedTerm({
      owner: 'utc',
      ownerZone: null,
      startDate: '2025-03-30T12:00:00.000Z',
      endDate: '2025-04-30T12:00:00.000Z',
      totalCost: null,
      monthlyCost: 10_000,
    });
    const insurance = await repo.getInsurance('utc', KIRITIMATI);
    expect(premiums(insurance.monthlyPremiumTrend)).toEqual([10_000]);
  });

  test('a Lagos owner six-month term stays six months for an Auckland viewer', async () => {
    await seedTerm({
      owner: 'lagos',
      ownerZone: 'Africa/Lagos',
      startDate: '2025-07-15T11:00:00.000Z',
      endDate: '2026-01-15T11:00:00.000Z',
      totalCost: 60_000,
      monthlyCost: null,
    });
    const insurance = await repo.getInsurance('lagos', 'Pacific/Auckland');
    expect(premiums(insurance.monthlyPremiumTrend)).toEqual(Array(6).fill(10_000));
  });

  test('a shared Lagos term stays six months for an Auckland member', async () => {
    await seedTerm({
      owner: 'lagos',
      ownerZone: 'Africa/Lagos',
      startDate: '2025-07-15T11:00:00.000Z',
      endDate: '2026-01-15T11:00:00.000Z',
      totalCost: 60_000,
      monthlyCost: null,
    });
    await seedUser(testDb.sql, { id: 'member', email: 'member@test.invalid', displayName: 'M' });
    await testDb.sql.run('UPDATE users SET time_zone = ? WHERE id = ?', [
      'Pacific/Auckland',
      'member',
    ]);
    const readable = [
      {
        vehicleId: 'veh-lagos',
        ownerId: 'lagos',
        hideFinancials: false,
        seesTrips: true,
        seesDrivers: true,
        archived: false,
      },
    ];
    const insurance = await repo.getInsurance('member', 'Pacific/Auckland', undefined, readable);
    expect(premiums(insurance.monthlyPremiumTrend)).toEqual(Array(6).fill(10_000));
  });

  test('an unknown remembered zone falls back to the UTC calendar', async () => {
    await seedTerm({ ...KIRITIMATI_SIX_MONTHS, ownerZone: 'Not/AZone' });
    const insurance = await repo.getInsurance('kiri', KIRITIMATI);
    expect(insurance.monthlyPremiumTrend).toHaveLength(7);
  });
});
