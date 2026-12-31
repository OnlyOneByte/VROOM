import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import type { VehicleRow } from '#lib/components/dashboard/dashboard-data.ts';
import type { AnalyticsQueryResponse } from '#lib/types/analytics.ts';

vi.mock('$app/navigation', () => ({ goto: () => Promise.resolve(), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/dashboard') } }));

let heroProps: Record<string, unknown> = {};
let rowCards: Array<{ rows: VehicleRow[] }> = [];
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/DashboardHero.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		heroProps = props;
	}
}));
vi.mock('#lib/components/dashboard/VehicleRowsCard.svelte', () => ({
	default: (_anchor: unknown, props: { rows: VehicleRow[] }) => {
		rowCards.push(props);
	}
}));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () => Promise.resolve([]),
		listNotifications: () => Promise.resolve([])
	}
}));

const STAMP = '2024-01-01T12:00:00.000Z';
const OWN = {
	id: 'own',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	ownerCurrency: 'USD'
} as Vehicle;
const VAN = {
	id: 'van',
	userId: 'owner-ana',
	make: 'Ford',
	model: 'Transit',
	year: 2021,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	ownerCurrency: 'USD',
	sharedAccess: { level: 'viewer', sharedBy: 'Ana', shareId: 'share-van' },
	createdAt: STAMP,
	updatedAt: STAMP
} satisfies Vehicle;

const getExpenseSummary = vi.fn();
const analyticsQuery = vi.fn();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([OWN, VAN]) }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseCount: () => Promise.resolve(1),
		getExpenseSummary: (...args: unknown[]) => getExpenseSummary(...args),
		getAllExpenses: () =>
			Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 4, offset: 0 } })
	}
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([]),
		getRecurringCost: () => Promise.resolve({ count: 0, monthlyTotal: 0 })
	}
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getAllPolicies: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: (...args: unknown[]) => analyticsQuery(...args) }
}));

import Page from '../+page.svelte';

function fuel(vehicleId: string, amount: number, currency?: string): ExpenseSummary {
	return {
		totalAmount: amount,
		expenseCount: 1,
		monthlyAverage: amount,
		recentAmount: amount,
		categoryBreakdown: [{ category: 'fuel', amount, count: 1 }],
		monthlyTrend: [],
		costBuckets: {
			ownershipTotal: 0,
			runningTotal: amount,
			previous: null,
			byVehicle: [{ vehicleId, ownershipTotal: 0, runningTotal: amount, previous: null }]
		},
		...(currency ? { currency } : {})
	};
}

function noExpenses(currency: string): ExpenseSummary {
	return {
		totalAmount: 0,
		expenseCount: 0,
		monthlyAverage: 0,
		recentAmount: 0,
		categoryBreakdown: [],
		monthlyTrend: [],
		costBuckets: { ownershipTotal: 0, runningTotal: 0, previous: null, byVehicle: [] },
		currency
	};
}

function costPerDistance(vehicleId: string, value: number): AnalyticsQueryResponse {
	return {
		metric: 'costPerDistance',
		unit: 'USD/miles',
		interval: 'none',
		groupBy: 'vehicle',
		compare: null,
		range: { start: 1, end: 2 },
		buckets: ['all'],
		bucketShares: [1],
		series: [{ key: vehicleId, label: 'Transit', values: [value] }],
		totals: { value: null, perBucket: null, perDistance: value, distance: 360 }
	};
}

function answerCostPerDistance(response: AnalyticsQueryResponse) {
	analyticsQuery.mockImplementation(({ metric }: { metric: string }) =>
		Promise.resolve(metric === 'costPerDistance' ? response : null)
	);
}

type Answer = (period: TimePeriod) => ExpenseSummary;

function answer(owned: Answer, van: Answer) {
	getExpenseSummary.mockImplementation(
		({ vehicleId, period }: { vehicleId?: string; period: TimePeriod }) =>
			Promise.resolve(vehicleId === VAN.id ? van(period) : owned(period))
	);
}

const rowOf = (id: string) => rowCards.flatMap(card => card.rows).find(row => row.id === id);

beforeEach(() => {
	heroProps = {};
	rowCards = [];
	getExpenseSummary.mockReset();
	analyticsQuery.mockReset();
	analyticsQuery.mockResolvedValue(null);
	history.replaceState(null, '', '/dashboard');
});

describe('dashboard spending by summary currency', () => {
	test("on a fresh load the shared car's row reads in its summary's currency when the vehicle list still says another", async () => {
		answer(
			() => fuel(OWN.id, 100, 'USD'),
			() => fuel(VAN.id, 90, 'EUR')
		);
		render(Page);

		await waitFor(() => expect(rowOf(VAN.id)?.spend).toBe(90));
		expect(rowOf(VAN.id)?.currency).toBe('EUR');
		expect(rowOf(OWN.id)?.currency).toBe('USD');
		expect(heroProps['total']).toBe(100);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 90 }]);
	});

	test("a shared car whose summary succeeds with no expense rows still reads in that summary's currency", async () => {
		answer(
			() => fuel(OWN.id, 100, 'USD'),
			() => noExpenses('EUR')
		);
		render(Page);

		await waitFor(() => expect(rowOf(VAN.id)?.currency).toBe('EUR'));
		expect(rowOf(VAN.id)?.spend).toBe(0);
		expect(heroProps['total']).toBe(100);
	});

	test("the summary's currency relabels a row's spend but not its running cost per distance", async () => {
		answerCostPerDistance(costPerDistance(VAN.id, 0.25));
		answer(
			() => fuel(OWN.id, 100, 'USD'),
			() => fuel(VAN.id, 90, 'EUR')
		);
		render(Page);

		await waitFor(() => expect(rowOf(VAN.id)?.runningPerDistance).toBe(0.25));
		expect(rowOf(VAN.id)?.currency).toBe('EUR');
		expect(rowOf(VAN.id)?.runningCurrency).toBe('USD');
	});

	test('after a period change whose owned summary comes back in another currency, the hero totals in that currency and keeps the shared car apart', async () => {
		answer(
			period => (period === '7d' ? fuel(OWN.id, 100, 'EUR') : fuel(OWN.id, 100, 'USD')),
			() => fuel(VAN.id, 40, 'USD')
		);
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));
		expect(heroProps['currency']).toBe('USD');

		(heroProps['onPeriodChange'] as (p: TimePeriod) => void)('7d');

		await waitFor(() => expect(heroProps['currency']).toBe('EUR'));
		expect(heroProps['total']).toBe(100);
		expect(heroProps['keptApart']).toEqual([{ currency: 'USD', amount: 40 }]);
		expect(rowOf(OWN.id)?.currency).toBe('EUR');
		expect(rowOf(VAN.id)?.currency).toBe('USD');
	});
});
