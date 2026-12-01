import type { Page, Route } from '@playwright/test';
import {
	ANALYTICS_SUMMARY,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	fulfillData,
	fulfillPage
} from './mock-api';
import { MOCK_NOW } from './mock-analytics';

type Row = Record<string, unknown>;

const CARS = [
	{ vehicleId: VEHICLE_CAMRY.id, vehicleName: '2020 Toyota Camry' },
	{ vehicleId: VEHICLE_CIVIC.id, vehicleName: '2019 Honda Civic' }
];

function recentMonths(count: number, now = MOCK_NOW): string[] {
	return Array.from({ length: count }, (_, i) => {
		const date = new Date(now.getFullYear(), now.getMonth() - count + i, 1);
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
	});
}

const MONTHS = recentMonths(5);

function midMonth(month: string): string {
	return `${month}-15T12:00:00.000Z`;
}

function perCar<T extends Row>(build: (month: string, i: number, car: number) => T) {
	return MONTHS.flatMap((month, i) =>
		CARS.map((car, c) => ({ month, ...car, ...build(month, i, c) }))
	);
}

function priceHistory(fuelType: string, base: number) {
	return MONTHS.map((month, i) => ({
		month,
		fuelType,
		count: 2,
		minPrice: base + i * 0.05 - 0.1,
		maxPrice: base + i * 0.05 + 0.1,
		meanPrice: base + i * 0.05,
		weightedPrice: base + i * 0.05,
		volume: 24,
		lastDate: midMonth(month)
	}));
}

export const FUEL_STATS = {
	...ANALYTICS_SUMMARY.fuelStats,
	monthlyConsumption: MONTHS.map((month, i) => ({ month, efficiency: 28 + i, volume: 20 + 2 * i })),
	gasPriceHistory: [...priceHistory('regular', 3.4), ...priceHistory('premium', 4.1)],
	fillupsByVehicle: CARS.map((car, c) => ({
		...car,
		count: 6 + c,
		volume: 60 + c * 5,
		cost: 210 + c * 20
	})),
	fillupCostByVehicle: perCar((_, i, c) => ({ avgCost: 40 + i * 2 + c * 5 })),
	odometerProgression: perCar((_, i, c) => ({ mileage: 30000 + c * 12000 + i * 900 })),
	costPerDistance: perCar((_, i, c) => ({ costPerDistance: 0.12 + i * 0.01 + c * 0.02 })),
	charging: {
		sessions: { currentYear: 8, previousYear: 5, currentMonth: 2, previousMonth: 1 },
		energy: { currentYear: 240, previousYear: 150, currentMonth: 60, previousMonth: 30 },
		efficiency: { avgEfficiency: 3.6, bestEfficiency: 4.1, worstEfficiency: 3.1 },
		sessionDetails: { avgEnergy: 30, minEnergy: 18, maxEnergy: 42 },
		averageCost: { perSession: 9.5, perEnergyUnit: 0.18 },
		priceHistory: [
			...priceHistory('home', 0.14).map(p => ({ ...p, count: 1 })),
			...priceHistory('public', 0.38).map(p => ({ ...p, count: 1 }))
		],
		byChargerType: [
			{
				chargerType: 'home',
				sessions: 6,
				energy: 180,
				energyShare: 0.75,
				pricePerEnergyUnit: 0.14
			},
			{
				chargerType: 'public',
				sessions: 2,
				energy: 60,
				energyShare: 0.25,
				pricePerEnergyUnit: 0.38
			}
		]
	}
};

export const FUEL_ADVANCED = {
	...ANALYTICS_SUMMARY.fuelAdvanced,
	seasonalEfficiency: [
		{ season: 'Winter', avgEfficiency: 26, fillupCount: 3 },
		{ season: 'Spring', avgEfficiency: 29, fillupCount: 4 },
		{ season: 'Summer', avgEfficiency: 31, fillupCount: 5 },
		{ season: 'Fall', avgEfficiency: 30, fillupCount: 4 }
	],
	vehicleRadar: CARS.map((car, c) => ({
		...car,
		fuelEfficiency: 70 + c * 20,
		fuelEfficiencyValue: 29 + c * 4,
		maintenanceCost: 60 - c * 10,
		reliability: 80 + c * 5,
		annualCost: 55 + c * 15,
		mileage: 75 - c * 25
	})),
	dayOfWeekPatterns: [
		'Monday',
		'Tuesday',
		'Wednesday',
		'Thursday',
		'Friday',
		'Saturday',
		'Sunday'
	].map((day, i) => ({ day, fillupCount: (i % 3) + 1, avgCost: 40 + i, avgVolume: 11 + (i % 2) })),
	monthlyCostHeatmap: MONTHS.map((month, i) => ({
		month,
		fuel: 120 + i * 10,
		maintenance: i % 2 === 0 ? 90 : 0,
		financial: 350,
		regulatory: i === 2 ? 180 : 0,
		enhancement: i === 4 ? 60 : 0,
		misc: 15
	})),
	fillupIntervals: [
		{ intervalLabel: '0-7 days', count: 4 },
		{ intervalLabel: '8-14 days', count: 7 },
		{ intervalLabel: '15-21 days', count: 3 },
		{ intervalLabel: '22+ days', count: 1 }
	]
};

export const CROSS_VEHICLE = {
	monthlyExpenseTrends: MONTHS.map((month, i) => ({ month, amount: 420 + i * 35 })),
	expenseByCategory: [
		{ category: 'fuel', amount: 980, percentage: 45 },
		{ category: 'maintenance', amount: 540, percentage: 25 },
		{ category: 'regulatory', amount: 430, percentage: 20 },
		{ category: 'misc', amount: 220, percentage: 10 }
	],
	vehicleCostComparison: CARS.map((car, c) => ({
		...car,
		totalCost: 1300 - c * 430,
		costPerDistance: 0.24 - c * 0.05
	})),
	fuelEfficiencyComparison: MONTHS.map((month, i) => ({
		month,
		vehicles: CARS.map((car, c) => ({ ...car, efficiency: 28 + c * 5 + (i % 3) }))
	})),
	units: ANALYTICS_SUMMARY.quickStats.units
};

export const FINANCING = {
	summary: {
		totalMonthlyPayments: 745.5,
		remainingBalance: 18200,
		monthlyInterestEstimate: 68,
		activeCount: 1,
		loanCount: 1,
		leaseCount: 0
	},
	vehicleDetails: [
		{
			...CARS[0],
			financingType: 'loan',
			monthlyPayment: 745.5,
			remainingBalance: 18200,
			apr: 4.5,
			monthlyInterestEstimate: 68,
			monthsRemaining: 25
		},
		{
			...CARS[1],
			financingType: 'own',
			monthlyPayment: 0,
			remainingBalance: 0,
			apr: null,
			monthlyInterestEstimate: 0,
			monthsRemaining: 0
		}
	],
	monthlyTimeline: MONTHS.map(month => ({ month, vehicles: [{ ...CARS[0], amount: 745.5 }] })),
	typeDistribution: [
		{ type: 'loan', value: 745.5, count: 1 },
		{ type: 'own', value: 0, count: 1 }
	],
	loanBreakdown: recentMonths(
		5,
		new Date(MOCK_NOW.getFullYear(), MOCK_NOW.getMonth() + 6, 1)
	).map((month, i) => ({ month, interest: 68 - i * 2, principal: 677.5 + i * 2 }))
};

export const INSURANCE = {
	summary: { totalMonthlyPremiums: 210, totalAnnualPremiums: 2520, activePoliciesCount: 2 },
	vehicleDetails: CARS.map((car, c) => ({
		...car,
		carrier: c === 0 ? 'State Farm' : 'Geico',
		monthlyPremium: 115 - c * 20,
		annualPremium: 1380 - c * 240,
		deductible: 500,
		coverageType: 'Full coverage'
	})),
	monthlyPremiumTrend: MONTHS.map((month, i) => ({ month, premiums: 195 + i * 5 })),
	costByCarrier: [
		{ carrier: 'State Farm', annualPremium: 1380, vehicleCount: 1 },
		{ carrier: 'Geico', annualPremium: 1140, vehicleCount: 1 }
	]
};

export const VEHICLE_EXPENSES = {
	maintenanceCosts: MONTHS.map((month, i) => ({ month, cost: i % 2 === 0 ? 90 : 0 })),
	fuelEfficiencyAndCost: MONTHS.map((month, i) => ({
		month,
		efficiency: 29 + i,
		cost: 120 + i * 10
	})),
	expenseBreakdown: [
		{ category: 'fuel', amount: 610 },
		{ category: 'maintenance', amount: 270 },
		{ category: 'regulatory', amount: 180 },
		{ category: 'misc', amount: 75 }
	]
};

function vehicleHealth(vehicleId: string) {
	const car = CARS.find(c => c.vehicleId === vehicleId) ?? CARS[0];
	return {
		...car,
		overallScore: 82,
		maintenanceRegularity: 78,
		mileageIntervalAdherence: 85,
		insuranceCoverage: 100
	};
}

function vehicleTco(vehicleId: string) {
	const car = CARS.find(c => c.vehicleId === vehicleId) ?? CARS[0];
	return {
		...car,
		purchasePrice: 26000,
		financingInterest: 1900,
		insuranceCost: 2760,
		fuelCost: 3100,
		maintenanceCost: 1450,
		otherCosts: 420,
		totalCost: 35630,
		ownershipMonths: 23,
		totalDistance: 14000,
		costPerDistance: 0.39,
		costPerMonth: 312
	};
}

export const VEHICLE_STATS = {
	period: 'all',
	totalMileage: 4000,
	currentMileage: 44000,
	currentOdometer: 44000,
	totalFuelConsumed: 140,
	totalChargeConsumed: 0,
	averageMpg: 29.5,
	averageMilesPerKwh: null,
	totalFuelCost: 480,
	totalChargeCost: 0,
	costPerMile: 0.25,
	fuelExpenseCount: 12,
	chargeExpenseCount: 0
};

function fuelEfficiencyTrend() {
	return MONTHS.map((month, i) => ({
		date: midMonth(month),
		efficiency: 28 + (i % 3) + i * 0.4,
		mileage: 40000 + i * 800
	}));
}

const EXPENSE_SUMMARY = {
	totalAmount: 1135,
	expenseCount: 14,
	monthlyAverage: 227,
	recentAmount: 240,
	categoryBreakdown: VEHICLE_EXPENSES.expenseBreakdown.map((c, i) => ({ ...c, count: 6 - i })),
	monthlyTrend: MONTHS.map((month, i) => ({
		period: month,
		amount: 190 + i * 20,
		count: 2 + (i % 2)
	})),
	costBuckets: {
		ownershipTotal: 180,
		runningTotal: 955,
		previous: null,
		byVehicle: [
			{ vehicleId: VEHICLE_CAMRY.id, ownershipTotal: 180, runningTotal: 955, previous: null }
		]
	}
};

function odometerHistory() {
	return [...MONTHS].reverse().map((month, i) => ({
		odometer: 44000 - i * 850,
		recordedAt: midMonth(month),
		source: i % 2 === 0 ? 'expense' : 'manual',
		sourceId: `odo-${i}`,
		note: null
	}));
}

export const FINANCED_CAMRY = {
	...VEHICLE_CAMRY,
	financing: {
		id: 'financing-1',
		vehicleId: VEHICLE_CAMRY.id,
		financingType: 'loan',
		provider: 'Example Credit Union',
		originalAmount: 40000,
		apr: 4.5,
		termMonths: 60,
		startDate: '2023-01-01T12:00:00.000Z',
		paymentAmount: 745.5,
		paymentFrequency: 'monthly',
		isActive: true,
		computedBalance: 18200,
		createdAt: '2023-01-01T12:00:00.000Z',
		updatedAt: '2023-01-01T12:00:00.000Z'
	}
};

const api = (path: string | RegExp) => (url: URL) =>
	typeof path === 'string' ? url.pathname === `/api/v1${path}` : path.test(url.pathname);

function vehicleIdOf(route: Route): string {
	return new URL(route.request().url()).searchParams.get('vehicleId') ?? VEHICLE_CAMRY.id;
}

export async function mockChartData(page: Page) {
	await page.route(api('/analytics/summary'), route =>
		fulfillData(route, { ...ANALYTICS_SUMMARY, fuelStats: FUEL_STATS, fuelAdvanced: FUEL_ADVANCED })
	);
	await page.route(api('/analytics/fuel-stats'), route => fulfillData(route, FUEL_STATS));
	await page.route(api('/analytics/fuel-advanced'), route => fulfillData(route, FUEL_ADVANCED));
	await page.route(api('/analytics/cross-vehicle'), route => fulfillData(route, CROSS_VEHICLE));
	await page.route(api('/analytics/financing'), route => fulfillData(route, FINANCING));
	await page.route(api('/analytics/insurance'), route => fulfillData(route, INSURANCE));
	await page.route(api('/analytics/vehicle-expenses'), route =>
		fulfillData(route, VEHICLE_EXPENSES)
	);
	await page.route(api('/analytics/vehicle-health'), route =>
		fulfillData(route, vehicleHealth(vehicleIdOf(route)))
	);
	await page.route(api('/analytics/vehicle-tco'), route =>
		fulfillData(route, vehicleTco(vehicleIdOf(route)))
	);
	await page.route(api('/analytics/fuel-efficiency'), route =>
		fulfillData(route, { fuelEfficiencyTrend: fuelEfficiencyTrend() })
	);
	await page.route(api('/expenses/summary'), route => fulfillData(route, EXPENSE_SUMMARY));
	await page.route(api('/expenses'), route =>
		new URL(route.request().url()).searchParams.get('category') === 'financial'
			? fulfillPage(route, [])
			: route.fallback()
	);
	await page.route(api(/^\/api\/v1\/vehicles\/[^/]+\/stats$/), route =>
		fulfillData(route, VEHICLE_STATS)
	);
	await page.route(api(/^\/api\/v1\/vehicles\/[^/]+\/photos$/), route => fulfillPage(route, []));
	await page.route(api(/^\/api\/v1\/odometer\/[^/]+\/history$/), route =>
		fulfillPage(route, odometerHistory())
	);
	await page.route(api(/^\/api\/v1\/financing\/[^/]+\/payments$/), route => fulfillData(route, []));
	await page.route(api('/community/compare'), route => route.fulfill({ status: 404 }));
}

export async function mockFinancedVehicle(page: Page) {
	await page.route(api('/vehicles'), route =>
		route.request().method() === 'GET'
			? fulfillData(route, [FINANCED_CAMRY, VEHICLE_CIVIC])
			: route.fallback()
	);
	await page.route(api(`/vehicles/${VEHICLE_CAMRY.id}`), route =>
		route.request().method() === 'GET' ? fulfillData(route, FINANCED_CAMRY) : route.fallback()
	);
}
