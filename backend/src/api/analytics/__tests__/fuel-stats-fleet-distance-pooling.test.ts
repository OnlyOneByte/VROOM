import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AnalyticsRepository } from '../repository';
import {
  type AnalyticsTestDb,
  openAnalyticsTestDb,
  seedExpense,
  seedUser,
  seedVehicle,
} from './analytics-test-db';
import type { TestExpense } from './analytics-test-generators';

let testDb: AnalyticsTestDb;
let repo: AnalyticsRepository;

beforeEach(async () => {
  testDb = await openAnalyticsTestDb();
  repo = new AnalyticsRepository(testDb.asyncDb);
});

afterEach(() => {
  testDb.close();
});

const USER = { id: 'user-fleet', email: 'fleet@test.com', displayName: 'Fleet' };
const VEH_A = { id: 'veh-a', userId: 'user-fleet', make: 'Toyota', model: 'A', year: 2022 };
const VEH_B = { id: 'veh-b', userId: 'user-fleet', make: 'Honda', model: 'B', year: 2022 };

function fillup(
  id: string,
  vehicleId: string,
  mileage: number,
  amount: number,
  daysAgo: number,
  volume: number
): TestExpense {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return {
    id,
    vehicleId,
    category: 'fuel',
    expenseAmount: amount,
    date: d,
    mileage,
    volume,
    fuelType: 'Regular',
    missedFillup: false,
  };
}

function rangeAll() {
  return {
    start: Math.floor(new Date(Date.UTC(2020, 0, 1)).getTime() / 1000),
    end: Math.floor(Date.now() / 1000) + 86_400,
  };
}

describe('fleet-wide fuel-stats pools per-vehicle distance by raw summation', () => {
  test('totalDistance is the SUM of each vehicle (max − min) span, not pooled across the whole fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());

    expect(stats.distance.totalDistance).toBe(1_000);
  });

  test('a MIXED mi+km fleet converts each span to the user unit before summing (no raw mi+km pool)', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());

    expect(stats.distance.totalDistance).toBeCloseTo(800 + 200 / 1.609344, 2);
    expect(stats.distance.totalDistance).not.toBe(1_000);
  });

  test('volume.currentYear + fillupDetails pool gal/L by RAW summation across the fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());

    expect(stats.volume.currentYear).toBe(50);
    expect(stats.fillupDetails.avgVolume).toBeCloseTo(12.5, 5);
    expect(stats.fillupDetails.minVolume).toBe(5);
    expect(stats.fillupDetails.maxVolume).toBe(20);
  });

  test('a MIXED gal+L fleet converts each volume to the user unit before pooling (no raw gal+L sum)', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'miles', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());

    const litreToGal = 10 / 3.785411784;
    expect(stats.volume.currentYear).toBeCloseTo(40 + litreToGal, 2);
    expect(stats.volume.currentYear).not.toBe(50);
    expect(stats.fillupDetails.maxVolume).toBeCloseTo(20, 5);
    expect(stats.fillupDetails.minVolume).toBeCloseTo(5 / 3.785411784, 2);
  });

  test('volume.previousYear converts each vehicle prev-window sum to the user unit before pooling (mixed gal+L)', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'miles', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    const d2023 = (mo: number, day: number): TestExpense => ({
      id: `p-${mo}-${day}`,
      vehicleId: VEH_A.id,
      category: 'fuel',
      expenseAmount: 40,
      date: new Date(Date.UTC(2023, mo, day)),
      mileage: 10_000 + mo * 100,
      volume: 20,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, d2023(2, 1));
    await seedExpense(testDb.sql, d2023(5, 1));
    await seedExpense(testDb.sql, {
      id: 'p-b1',
      vehicleId: VEH_B.id,
      category: 'fuel',
      expenseAmount: 40,
      date: new Date(Date.UTC(2023, 2, 2)),
      mileage: 50_000,
      volume: 5,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, {
      id: 'p-b2',
      vehicleId: VEH_B.id,
      category: 'fuel',
      expenseAmount: 40,
      date: new Date(Date.UTC(2023, 5, 2)),
      mileage: 50_200,
      volume: 5,
      fuelType: 'Regular',
      missedFillup: false,
    });

    const range = {
      start: Math.floor(new Date(Date.UTC(2024, 0, 1)).getTime() / 1000),
      end: Math.floor(new Date(Date.UTC(2025, 0, 1)).getTime() / 1000),
    };
    const stats = await repo.getFuelStats(USER.id, range);

    expect(stats.volume.previousYear).toBeCloseTo(40 + 10 / 3.785411784, 2);
    expect(stats.volume.previousYear).not.toBeCloseTo(50, 1);
  });

  test('fillups.previousYear excludes volume-null split siblings', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);

    await seedExpense(testDb.sql, {
      id: 'py-real-a',
      vehicleId: VEH_A.id,
      category: 'fuel',
      expenseAmount: 40,
      date: new Date(Date.UTC(2023, 2, 10)),
      mileage: 10_000,
      volume: 10,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, {
      id: 'py-real-b',
      vehicleId: VEH_B.id,
      category: 'fuel',
      expenseAmount: 38,
      date: new Date(Date.UTC(2023, 2, 12)),
      mileage: 50_000,
      volume: 9,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, {
      id: 'py-split-a',
      vehicleId: VEH_A.id,
      category: 'fuel',
      expenseAmount: 13,
      date: new Date(Date.UTC(2023, 4, 1)),
      mileage: null,
      volume: null,
      fuelType: null,
      missedFillup: false,
    });
    await seedExpense(testDb.sql, {
      id: 'py-split-b',
      vehicleId: VEH_B.id,
      category: 'fuel',
      expenseAmount: 13,
      date: new Date(Date.UTC(2023, 4, 1)),
      mileage: null,
      volume: null,
      fuelType: null,
      missedFillup: false,
    });

    const range = {
      start: Math.floor(new Date(Date.UTC(2024, 0, 1)).getTime() / 1000),
      end: Math.floor(new Date(Date.UTC(2025, 0, 1)).getTime() / 1000),
    };
    const stats = await repo.getFuelStats(USER.id, range);

    expect(stats.fillups.previousYear).toBe(2);
    expect(stats.volume.previousYear).toBe(19);
  });

  test('monthlyConsumption volume is converted to the user unit before pooling on a MIXED gal+L fleet (no raw gal+L sum)', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'miles', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());
    const totalVolume = stats.monthlyConsumption.reduce((s, m) => s + m.volume, 0);

    expect(totalVolume).toBeCloseTo(40 + 10 / 3.785411784, 2);
    expect(totalVolume).not.toBeCloseTo(50, 1);
  });

  test('best/worst cost-per-distance span the per-pair values across the WHOLE fleet (un-normalized scalars)', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_800, 40, 30, 20));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 5));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_200, 40, 30, 5));

    const stats = await repo.getFuelStats(USER.id, rangeAll());

    expect(stats.averageCost.bestCostPerDistance).toBeCloseTo(0.05, 5);
    expect(stats.averageCost.worstCostPerDistance).toBeCloseTo(0.2, 5);
  });

  test('seasonal avgEfficiency converts each gas pair to the user unit before pooling on a MIXED mi/gal+km/L fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    const jan = (day: number) => new Date(Date.UTC(2024, 0, day));
    const fuelOn = (
      id: string,
      vid: string,
      mileage: number,
      vol: number,
      day: number
    ): TestExpense => ({
      id,
      vehicleId: vid,
      category: 'fuel',
      expenseAmount: 50,
      date: jan(day),
      mileage,
      volume: vol,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, fuelOn('a1', VEH_A.id, 10_000, 10, 5));
    await seedExpense(testDb.sql, fuelOn('a2', VEH_A.id, 10_300, 10, 10));
    await seedExpense(testDb.sql, fuelOn('b1', VEH_B.id, 50_000, 8, 6));
    await seedExpense(testDb.sql, fuelOn('b2', VEH_B.id, 50_320, 8, 11));

    const adv = await repo.getFuelAdvanced(USER.id, rangeAll());
    const winter = adv.seasonalEfficiency.find((s) => s.season === 'Winter');
    const expectedAvg = (300 + 320 / 1.609344) / (10 + 8 / 3.785411784);

    expect(winter?.avgEfficiency).toBeCloseTo(expectedAvg, 1);
    expect(winter?.avgEfficiency).not.toBeCloseTo(35, 0);
    expect(winter?.fillupCount).toBe(4);
  });

  test('dayOfWeek avgVolume converts each fillup volume to the user unit before pooling on a MIXED gal+L fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'miles', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    const mon = (day: number) => new Date(Date.UTC(2024, 0, day));
    const fuelOn = (
      id: string,
      vid: string,
      mileage: number,
      vol: number,
      day: number
    ): TestExpense => ({
      id,
      vehicleId: vid,
      category: 'fuel',
      expenseAmount: 50,
      date: mon(day),
      mileage,
      volume: vol,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, fuelOn('a1', VEH_A.id, 10_000, 10, 1));
    await seedExpense(testDb.sql, fuelOn('a2', VEH_A.id, 10_300, 10, 8));
    await seedExpense(testDb.sql, fuelOn('b1', VEH_B.id, 50_000, 8, 15));
    await seedExpense(testDb.sql, fuelOn('b2', VEH_B.id, 50_320, 8, 22));

    const adv = await repo.getFuelAdvanced(USER.id, rangeAll());
    const monday = adv.dayOfWeekPatterns.find((d) => d.day === 'Monday');
    const litreToGal = 8 / 3.785411784;
    const expectedAvgVolume = (10 + 10 + litreToGal + litreToGal) / 4;

    expect(monday?.avgVolume).toBeCloseTo(expectedAvgVolume, 2);
    expect(monday?.avgVolume).not.toBeCloseTo(9, 1);
    expect(monday?.fillupCount).toBe(4);
    expect(monday?.avgCost).toBeCloseTo(50, 5);
  });

  test('vehicleRadar fuelEfficiency normalizes CONVERTED gas-MPG so a mixed mi/gal+km/L fleet ranks like-with-like', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);

    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 10));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_300, 40, 30, 10));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_360, 40, 30, 20));

    const adv = await repo.getFuelAdvanced(USER.id, rangeAll());
    const a = adv.vehicleRadar.find((r) => r.vehicleId === VEH_A.id);
    const b = adv.vehicleRadar.find((r) => r.vehicleId === VEH_B.id);

    expect(b?.fuelEfficiency).toBe(100);
    expect(a?.fuelEfficiency).toBe(10);
    expect(a?.fuelEfficiency).not.toBe(100);
  });

  test('year-end efficiencyTrend, avgEfficiency and totalDistance convert each vehicle before pooling on a MIXED mi/gal+km/L fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);
    const jan = (day: number) => new Date(Date.UTC(2024, 0, day));
    const fuelOn = (id: string, vid: string, mileage: number, vol: number, day: number) => ({
      id,
      vehicleId: vid,
      category: 'fuel',
      expenseAmount: 50,
      date: jan(day),
      mileage,
      volume: vol,
      fuelType: 'Regular',
      missedFillup: false,
    });
    await seedExpense(testDb.sql, fuelOn('a1', VEH_A.id, 10_000, 10, 5));
    await seedExpense(testDb.sql, fuelOn('a2', VEH_A.id, 10_300, 10, 10));
    await seedExpense(testDb.sql, fuelOn('b1', VEH_B.id, 50_000, 8, 6));
    await seedExpense(testDb.sql, fuelOn('b2', VEH_B.id, 50_320, 8, 11));

    const ye = await repo.getYearEnd(USER.id, 2024);
    const expectedAvg = (300 + 320 / 1.609344) / (10 + 8 / 3.785411784);

    expect(ye.avgEfficiency).toBeCloseTo(expectedAvg, 1);
    expect(ye.efficiencyTrend).toHaveLength(1);
    expect(ye.efficiencyTrend[0]?.efficiency).toBeCloseTo(expectedAvg, 1);
    expect(ye.totalDistance).toBeCloseTo(300 + 320 / 1.609344, 1);
  });

  test('summary converts the same as the standalone getters on a MIXED fleet', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);
    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 10));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_300, 40, 30, 10));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_360, 40, 30, 20));

    const summary = await repo.getSummary(USER.id, rangeAll());
    const [quick, stats, adv] = await Promise.all([
      repo.getQuickStats(USER.id, rangeAll()),
      repo.getFuelStats(USER.id, rangeAll()),
      repo.getFuelAdvanced(USER.id, rangeAll()),
    ]);

    expect(summary.quickStats.avgEfficiency).toBeCloseTo(quick.avgEfficiency ?? Number.NaN, 6);
    expect(summary.fuelStats.distance.totalDistance).toBeCloseTo(stats.distance.totalDistance, 6);
    expect(summary.fuelStats.volume.currentYear).toBeCloseTo(stats.volume.currentYear, 6);
    expect(summary.fuelAdvanced.seasonalEfficiency).toEqual(adv.seasonalEfficiency);
    expect(stats.distance.totalDistance).toBeCloseTo(300 + 360 / 1.609344, 1);
  });

  test('quick stats cost per distance divides the spending of vehicles with a distance by the fleet distance in user units', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);
    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 10));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_300, 40, 30, 10));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 40, 60, 20));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_360, 40, 30, 20));
    await seedExpense(testDb.sql, {
      ...fillup('m1', VEH_A.id, 0, 100, 20, 0),
      category: 'maintenance',
      mileage: null,
      volume: null,
      fuelType: null,
    });

    const quick = await repo.getQuickStats(USER.id, rangeAll());
    const summary = await repo.getSummary(USER.id, rangeAll());

    expect(quick.costPerDistance).toBeCloseTo(260 / (300 + 360 / 1.609344), 6);
    expect(summary.quickStats.costPerDistance).toBeCloseTo(quick.costPerDistance ?? Number.NaN, 6);
  });

  test('cost per distance leaves out the spending of a vehicle with no distance in the range', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 150, 60, 10));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 11_000, 150, 30, 10));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 200, 40, 10));
    await seedExpense(testDb.sql, {
      ...fillup('i1', VEH_B.id, 0, 500, 20, 0),
      category: 'financial',
      mileage: null,
      volume: null,
      fuelType: null,
    });

    const [quick, stats, summary] = await Promise.all([
      repo.getQuickStats(USER.id, rangeAll()),
      repo.getFuelStats(USER.id, rangeAll()),
      repo.getSummary(USER.id, rangeAll()),
    ]);

    expect(quick.costPerDistance).toBeCloseTo(300 / 1000, 9);
    expect(summary.quickStats.costPerDistance).toBeCloseTo(300 / 1000, 9);
    expect(stats.averageCost.costPerDistance).toBeCloseTo(300 / 1000, 9);
    expect(summary.fuelStats.averageCost.costPerDistance).toBeCloseTo(300 / 1000, 9);
  });

  test('year-end cost per distance leaves out the spending of a vehicle with no distance', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    const at = (
      id: string,
      vehicleId: string,
      mileage: number | null,
      amount: number,
      day: number
    ) => ({
      ...fillup(id, vehicleId, mileage ?? 0, amount, 0, 10),
      date: new Date(Date.UTC(2024, 3, day, 12)),
      mileage,
    });
    await seedExpense(testDb.sql, at('a1', VEH_A.id, 10_000, 150, 1));
    await seedExpense(testDb.sql, at('a2', VEH_A.id, 11_000, 150, 20));
    await seedExpense(testDb.sql, at('b1', VEH_B.id, 50_000, 200, 10));
    await seedExpense(testDb.sql, {
      ...at('f1', VEH_B.id, null, 500, 15),
      category: 'financial',
      volume: null,
      fuelType: null,
    });

    const yearEnd = await repo.getYearEnd(USER.id, 2024);

    expect(yearEnd.totalSpent).toBe(1000);
    expect(yearEnd.costPerDistance).toBeCloseTo(300 / 1000, 9);
  });

  test('quick stats have no cost per distance without two odometer readings', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 40, 60, 10));

    const quick = await repo.getQuickStats(USER.id, rangeAll());

    expect(quick.costPerDistance).toBeNull();
  });
});

describe('a mixed mpg + km/L fleet pools efficiency, cost and price in the user units', () => {
  const KM_PER_MILE = 1.609344;
  const LITERS_PER_GALLON = 3.785411784;
  const toMpg = (kmPerLiter: number) => (kmPerLiter * LITERS_PER_GALLON) / KM_PER_MILE;

  async function seedMixedFleet(bMileage: number, bVolume: number): Promise<void> {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await testDb.sql.run('UPDATE vehicles SET unit_preferences = ? WHERE id = ?', [
      JSON.stringify({ distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }),
      VEH_B.id,
    ]);
    await seedExpense(testDb.sql, fillup('a1', VEH_A.id, 10_000, 4000, 60, 10));
    await seedExpense(testDb.sql, fillup('a2', VEH_A.id, 10_300, 4000, 30, 10));
    await seedExpense(testDb.sql, fillup('b1', VEH_B.id, 50_000, 4000, 60, 25));
    await seedExpense(testDb.sql, fillup('b2', VEH_B.id, 50_000 + bMileage, 4000, 30, bVolume));
  }

  test('best/avg/worst MPG, cost per mile and $/gal are converted before pooling', async () => {
    await seedMixedFleet(375, 25);
    const stats = await repo.getFuelStats(USER.id, rangeAll());
    const quick = await repo.getQuickStats(USER.id, rangeAll());

    const bMpg = toMpg(15);
    expect(stats.fuelConsumption.bestEfficiency).toBeCloseTo(bMpg, 6);
    expect(stats.fuelConsumption.worstEfficiency).toBeCloseTo(30, 6);
    expect(stats.fuelConsumption.avgEfficiency).toBeCloseTo(
      (300 + 375 / KM_PER_MILE) / (10 + 25 / LITERS_PER_GALLON),
      6
    );
    expect(stats.fuelConsumption.avgEfficiency).toBeCloseTo(quick.avgEfficiency ?? 0, 6);

    const bMiles = 375 / KM_PER_MILE;
    expect(stats.averageCost.bestCostPerDistance).toBeCloseTo(4000 / 300, 6);
    expect(stats.averageCost.worstCostPerDistance).toBeCloseTo(4000 / bMiles, 6);
    const bChart = stats.costPerDistance.find((r) => r.vehicleId === VEH_B.id);
    expect(bChart?.costPerDistance).toBeCloseTo(4000 / bMiles, 6);

    const low = Math.min(...stats.gasPriceHistory.map((g) => g.minPrice));
    const high = Math.max(...stats.gasPriceHistory.map((g) => g.maxPrice));
    expect(low).toBeCloseTo(400, 6);
    expect(high).toBeCloseTo(4000 / (25 / LITERS_PER_GALLON), 6);
  });

  test('sanity bands run in mpg and miles: a 4 km/L fill-up 1200 km later is kept', async () => {
    await seedMixedFleet(1200, 300);
    const stats = await repo.getFuelStats(USER.id, rangeAll());
    expect(stats.fuelConsumption.worstEfficiency).toBeCloseTo(toMpg(4), 6);
  });
});

describe('one vehicle with a short top-up: every average is total distance over total fuel', () => {
  const on = (day: number) => new Date(Date.UTC(2024, 0, day, 12));
  const fill = (
    id: string,
    vehicleId: string,
    mileage: number,
    volume: number,
    day: number,
    fuelType = 'Regular'
  ): TestExpense => ({
    id,
    vehicleId,
    category: 'fuel',
    expenseAmount: 40,
    date: on(day),
    mileage,
    volume,
    fuelType,
    missedFillup: false,
  });

  test('gas: quick stats, fuel stats, monthly consumption and year-end agree on 320 / 10.5', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedExpense(testDb.sql, fill('a1', VEH_A.id, 10_000, 10, 5));
    await seedExpense(testDb.sql, fill('a2', VEH_A.id, 10_300, 10, 10));
    await seedExpense(testDb.sql, fill('a3', VEH_A.id, 10_320, 0.5, 12));

    const pooled = 320 / 10.5;
    const [quick, stats, yearEnd] = await Promise.all([
      repo.getQuickStats(USER.id, rangeAll()),
      repo.getFuelStats(USER.id, rangeAll()),
      repo.getYearEnd(USER.id, 2024),
    ]);

    expect(quick.avgEfficiency).toBeCloseTo(pooled, 6);
    expect(stats.fuelConsumption.avgEfficiency).toBeCloseTo(pooled, 6);
    expect(stats.monthlyConsumption.find((m) => m.month === '2024-01')?.efficiency).toBeCloseTo(
      pooled,
      6
    );
    expect(yearEnd.avgEfficiency).toBeCloseTo(pooled, 6);
    expect(yearEnd.efficiencyTrend[0]?.efficiency).toBeCloseTo(pooled, 6);
  });

  test('charging: the mi/kWh average pools distance over energy', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_B);
    await seedExpense(testDb.sql, fill('c1', VEH_B.id, 1000, 30, 5, 'Electric'));
    await seedExpense(testDb.sql, fill('c2', VEH_B.id, 1120, 40, 10, 'Electric'));
    await seedExpense(testDb.sql, fill('c3', VEH_B.id, 1130, 2, 12, 'Electric'));

    const stats = await repo.getFuelStats(USER.id, rangeAll());
    expect(stats.charging.efficiency.avgEfficiency).toBeCloseTo(130 / 42, 6);
  });

  test('a missed fill-up skips only the interval ending at it, so the next interval still counts', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedExpense(testDb.sql, fill('a1', VEH_A.id, 10_000, 10, 5));
    await seedExpense(testDb.sql, { ...fill('a2', VEH_A.id, 10_300, 15, 10), missedFillup: true });
    await seedExpense(testDb.sql, fill('a3', VEH_A.id, 10_600, 10, 15));

    const [quick, stats] = await Promise.all([
      repo.getQuickStats(USER.id, rangeAll()),
      repo.getFuelStats(USER.id, rangeAll()),
    ]);
    expect(quick.avgEfficiency).toBeCloseTo(30, 6);
    expect(stats.fuelConsumption.avgEfficiency).toBeCloseTo(30, 6);
    expect(stats.fuelConsumption.worstEfficiency).toBeCloseTo(30, 6);
  });

  test('the vehicle radar ranks fuel efficiency by each vehicle’s pooled average', async () => {
    await seedUser(testDb.sql, USER);
    await seedVehicle(testDb.sql, VEH_A);
    await seedVehicle(testDb.sql, VEH_B);
    await seedExpense(testDb.sql, fill('a1', VEH_A.id, 10_000, 10, 5));
    await seedExpense(testDb.sql, fill('a2', VEH_A.id, 10_300, 10, 10));
    await seedExpense(testDb.sql, fill('a3', VEH_A.id, 10_320, 0.5, 12));
    await seedExpense(testDb.sql, fill('b1', VEH_B.id, 50_000, 10, 6));
    await seedExpense(testDb.sql, fill('b2', VEH_B.id, 50_330, 10, 11));

    const adv = await repo.getFuelAdvanced(USER.id, rangeAll());
    const a = adv.vehicleRadar.find((r) => r.vehicleId === VEH_A.id);
    const b = adv.vehicleRadar.find((r) => r.vehicleId === VEH_B.id);
    expect(b?.fuelEfficiency ?? 0).toBeGreaterThan(a?.fuelEfficiency ?? 0);
  });
});
