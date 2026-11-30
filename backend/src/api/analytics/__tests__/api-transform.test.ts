import { describe, expect, test } from 'bun:test';
import {
  crossVehicleToApi,
  financingToApi,
  fuelAdvancedToApi,
  fuelStatsToApi,
  quickStatsToApi,
  vehicleTcoToApi,
} from '../api-transform';
import type {
  CrossVehicleData,
  FinancingData,
  FuelAdvancedData,
  FuelStatsData,
  QuickStatsData,
  VehicleTCOData,
} from '../repository';

describe('analytics api-transform: money cents→dollars, non-money untouched', () => {
  test('quickStats: ytdSpending and costPerDistance cents→dollars; counts/efficiency/score untouched', () => {
    const d: QuickStatsData = {
      vehicleCount: 3,
      ytdSpending: 123456,
      avgEfficiency: 28.5,
      costPerDistance: 21,
      fleetHealthScore: 87,
      units: { distanceUnit: 'mi', volumeUnit: 'gal', chargeUnit: 'kWh' },
    };
    const r = quickStatsToApi(d, 100);
    expect(r.ytdSpending).toBe(1234.56);
    expect(r.costPerDistance).toBe(0.21);
    expect(r.vehicleCount).toBe(3);
    expect(r.avgEfficiency).toBe(28.5);
    expect(r.fleetHealthScore).toBe(87);
  });

  test('fuelAdvanced: vehicleRadar scores stay 0-100 even though their names look like costs', () => {
    const d = {
      maintenanceTimeline: [],
      seasonalEfficiency: [{ season: 'Summer', avgEfficiency: 30, fillupCount: 4 }],
      vehicleRadar: [
        {
          vehicleId: 'v1',
          vehicleName: 'Camry',
          fuelEfficiency: 75,
          fuelEfficiencyValue: 31.2,
          maintenanceCost: 80,
          reliability: 90,
          annualCost: 60,
          mileage: 50,
        },
      ],
      dayOfWeekPatterns: [{ day: 'Mon', fillupCount: 2, avgCost: 5000, avgVolume: 12 }],
      monthlyCostHeatmap: [
        {
          month: '2024-01',
          fuel: 10000,
          maintenance: 20000,
          financial: 30000,
          regulatory: 0,
          enhancement: 0,
          misc: 500,
        },
      ],
      fillupIntervals: [{ intervalLabel: '0-7d', count: 3 }],
    } as FuelAdvancedData;
    const r = fuelAdvancedToApi(d, 100);
    expect(r.vehicleRadar[0].maintenanceCost).toBe(80);
    expect(r.vehicleRadar[0].annualCost).toBe(60);
    expect(r.vehicleRadar[0].fuelEfficiency).toBe(75);
    expect(r.vehicleRadar[0].reliability).toBe(90);
    expect(r.vehicleRadar[0].mileage).toBe(50);
    expect(r.dayOfWeekPatterns[0].avgCost).toBe(50);
    expect(r.monthlyCostHeatmap[0].fuel).toBe(100);
    expect(r.monthlyCostHeatmap[0].maintenance).toBe(200);
    expect(r.monthlyCostHeatmap[0].financial).toBe(300);
    expect(r.monthlyCostHeatmap[0].misc).toBe(5);
    expect(r.seasonalEfficiency[0].avgEfficiency).toBe(30);
  });

  test('fuelStats: cost + cents-per-unit ratios convert; volume/efficiency/distance untouched', () => {
    const d = {
      fillups: { currentYear: 10, previousYear: 8, currentMonth: 1, previousMonth: 2 },
      volume: { currentYear: 100, previousYear: 90, currentMonth: 10, previousMonth: 12 },
      fuelConsumption: { avgEfficiency: 28, bestEfficiency: 35, worstEfficiency: 20 },
      fillupDetails: { avgVolume: 10, minVolume: 5, maxVolume: 15 },
      averageCost: {
        perFillup: 4500,
        bestCostPerDistance: 12,
        worstCostPerDistance: 30,
        avgCostPerDay: 800,
        costPerDistance: 13,
      },
      monthlySpend: { months: 6, fuel: 4550, charging: 1450 },
      previous: {
        costPerDistance: 14,
        monthlySpend: { months: 12, fuel: 4000, charging: null },
        avgEfficiency: 27,
        chargeAvgEfficiency: null,
      },
      distance: { totalDistance: 1000, avgPerDay: 30, avgPerMonth: 900 },
      monthlyConsumption: [{ month: '2024-01', efficiency: 28, volume: 40 }],
      gasPriceHistory: [
        {
          month: '2024-01',
          fuelType: 'regular',
          count: 2,
          minPrice: 300,
          maxPrice: 400,
          meanPrice: 350,
          weightedPrice: 360,
          volume: 12.5,
          lastDate: '2024-01-20',
        },
      ],
      fillupsByVehicle: [{ vehicleId: 'v1', vehicleName: 'C', count: 3, volume: 36, cost: 13500 }],
      chargingByVehicle: [{ vehicleId: 'v2', vehicleName: 'E', count: 4, volume: 60, cost: 3600 }],
      fillupCostByVehicle: [{ month: '2024-01', vehicleId: 'v1', vehicleName: 'C', avgCost: 5000 }],
      odometerProgression: [
        { month: '2024-01', vehicleId: 'v1', vehicleName: 'C', mileage: 42000 },
      ],
      costPerDistance: [
        { month: '2024-01', vehicleId: 'v1', vehicleName: 'C', costPerDistance: 15 },
      ],
      charging: {
        sessions: { currentYear: 4, previousYear: 2, currentMonth: 1, previousMonth: 1 },
        energy: { currentYear: 60, previousYear: 30, currentMonth: 15, previousMonth: 15 },
        efficiency: { avgEfficiency: 4, bestEfficiency: 5, worstEfficiency: 3 },
        sessionDetails: { avgEnergy: 15, minEnergy: 10, maxEnergy: 20 },
        averageCost: { perSession: 900, perEnergyUnit: 60 },
        priceHistory: [
          {
            month: '2024-01',
            fuelType: 'Level 2 (AC)',
            count: 1,
            minPrice: 30,
            maxPrice: 30,
            meanPrice: 30,
            weightedPrice: 30,
            volume: 15,
            lastDate: '2024-01-05',
          },
        ],
        byChargerType: [
          {
            chargerType: 'home',
            sessions: 3,
            energy: 45,
            energyShare: 0.75,
            pricePerEnergyUnit: 14,
          },
          {
            chargerType: 'unspecified',
            sessions: 1,
            energy: 15,
            energyShare: 0.25,
            pricePerEnergyUnit: null,
          },
        ],
      },
    } as FuelStatsData;
    const r = fuelStatsToApi(d, 100);
    expect(r.averageCost.perFillup).toBe(45);
    expect(r.averageCost.bestCostPerDistance).toBe(0.12);
    expect(r.averageCost.costPerDistance).toBe(0.13);
    expect(r.monthlySpend).toEqual({ months: 6, fuel: 45.5, charging: 14.5 });
    expect(r.previous).toEqual({
      costPerDistance: 0.14,
      monthlySpend: { months: 12, fuel: 40, charging: null },
      avgEfficiency: 27,
      chargeAvgEfficiency: null,
    });
    expect(r.gasPriceHistory).toEqual([
      {
        month: '2024-01',
        fuelType: 'regular',
        count: 2,
        minPrice: 3,
        maxPrice: 4,
        meanPrice: 3.5,
        weightedPrice: 3.6,
        volume: 12.5,
        lastDate: '2024-01-20',
      },
    ]);
    expect(r.fillupsByVehicle).toEqual([
      { vehicleId: 'v1', vehicleName: 'C', count: 3, volume: 36, cost: 135 },
    ]);
    expect(r.chargingByVehicle).toEqual([
      { vehicleId: 'v2', vehicleName: 'E', count: 4, volume: 60, cost: 36 },
    ]);
    expect(r.charging.byChargerType.map((t) => t.pricePerEnergyUnit)).toEqual([0.14, null]);
    expect(r.charging.byChargerType[0]?.energy).toBe(45);
    expect(r.fillupCostByVehicle[0].avgCost).toBe(50);
    expect(r.costPerDistance[0].costPerDistance).toBe(0.15);
    expect(r.volume.currentYear).toBe(100);
    expect(r.fuelConsumption.avgEfficiency).toBe(28);
    expect(r.distance.totalDistance).toBe(1000);
    expect(r.odometerProgression[0].mileage).toBe(42000);
    expect(r.charging.averageCost.perSession).toBe(9);
    expect(r.charging.averageCost.perEnergyUnit).toBe(0.6);
    expect(r.charging.energy.currentYear).toBe(60);
    expect(r.charging.efficiency.avgEfficiency).toBe(4);
    expect(r.charging.sessionDetails.maxEnergy).toBe(20);
    expect(r.charging.priceHistory[0]).toMatchObject({
      month: '2024-01',
      minPrice: 0.3,
      maxPrice: 0.3,
      meanPrice: 0.3,
      weightedPrice: 0.3,
      volume: 15,
      count: 1,
    });
  });

  test('financing: payments/balances/interest convert; apr (percent) untouched', () => {
    const d = {
      summary: {
        totalMonthlyPayments: 50000,
        remainingBalance: 2000000,
        monthlyInterestEstimate: 8333,
        activeCount: 1,
        loanCount: 1,
        leaseCount: 0,
      },
      vehicleDetails: [
        {
          vehicleId: 'v1',
          vehicleName: 'C',
          financingType: 'loan',
          monthlyPayment: 50000,
          remainingBalance: 2000000,
          apr: 5.5,
          monthlyInterestEstimate: 8333,
          monthsRemaining: 40,
        },
      ],
      monthlyTimeline: [
        { month: '2024-01', vehicles: [{ vehicleId: 'v1', vehicleName: 'C', amount: 50000 }] },
      ],
      typeDistribution: [{ type: 'loan', value: 50000, count: 1 }],
      loanBreakdown: [{ month: '2024-01', interest: 8333, principal: 41667 }],
    } as FinancingData;
    const r = financingToApi(d, 100);
    expect(r.summary.totalMonthlyPayments).toBe(500);
    expect(r.summary.remainingBalance).toBe(20000);
    expect(r.vehicleDetails[0].monthlyPayment).toBe(500);
    expect(r.vehicleDetails[0].apr).toBe(5.5);
    expect(r.monthlyTimeline[0].vehicles[0].amount).toBe(500);
    expect(r.typeDistribution[0].value).toBe(500);
    expect(r.typeDistribution[0].count).toBe(1);
    expect(r.loanBreakdown[0].interest).toBe(83.33);
    expect(r.loanBreakdown[0].principal).toBe(416.67);
  });

  test('crossVehicle: amounts/costPerDistance convert; percentage/efficiency untouched', () => {
    const d = {
      monthlyExpenseTrends: [{ month: '2024-01', amount: 12345 }],
      expenseByCategory: [{ category: 'fuel', amount: 50000, percentage: 42.5 }],
      vehicleCostComparison: [
        { vehicleId: 'v1', vehicleName: 'C', totalCost: 100000, costPerDistance: 25 },
      ],
      fuelEfficiencyComparison: [
        { month: '2024-01', vehicles: [{ vehicleId: 'v1', vehicleName: 'C', efficiency: 28 }] },
      ],
      units: { distanceUnit: 'mi', volumeUnit: 'gal', chargeUnit: 'kWh' },
    } as CrossVehicleData;
    const r = crossVehicleToApi(d, 100);
    expect(r.monthlyExpenseTrends[0].amount).toBe(123.45);
    expect(r.expenseByCategory[0].amount).toBe(500);
    expect(r.expenseByCategory[0].percentage).toBe(42.5);
    expect(r.vehicleCostComparison[0].totalCost).toBe(1000);
    expect(r.vehicleCostComparison[0].costPerDistance).toBe(0.25);
    expect(r.fuelEfficiencyComparison[0].vehicles[0].efficiency).toBe(28);
  });

  test('vehicleTco: all cost buckets + ratios convert; null purchasePrice stays null', () => {
    const d = {
      vehicleId: 'v1',
      vehicleName: 'C',
      purchasePrice: null,
      financingInterest: 10000,
      insuranceCost: 20000,
      fuelCost: 30000,
      maintenanceCost: 40000,
      otherCosts: 5000,
      totalCost: 105000,
      ownershipMonths: 12,
      totalDistance: 12000,
      costPerDistance: 9,
      costPerMonth: 8750,
    } as VehicleTCOData;
    const r = vehicleTcoToApi(d, 100);
    expect(r.purchasePrice).toBeNull();
    expect(r.totalCost).toBe(1050);
    expect(r.costPerMonth).toBe(87.5);
    expect(r.costPerDistance).toBe(0.09);
    expect(r.ownershipMonths).toBe(12);
    expect(r.totalDistance).toBe(12000);
  });
});
