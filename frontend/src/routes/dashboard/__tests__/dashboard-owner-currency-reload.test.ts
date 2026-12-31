import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import type { VehicleRow } from '#lib/components/dashboard/dashboard-data.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/dashboard') }
}));

let heroProps: Record<string, unknown> = {};
let rowProps: Record<string, unknown> = {};
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/DashboardHero.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		heroProps = props;
	}
}));
vi.mock('#lib/components/dashboard/VehicleRowsCard.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		rowProps = props;
	}
}));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () => Promise.resolve([]),
		listNotifications: () => Promise.resolve([])
	}
}));

const getVehicles = vi.fn();
const getExpenseSummary = vi.fn();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: (...args: unknown[]) => getVehicles(...args) }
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
	analyticsApi: { query: () => Promise.resolve(null) }
}));

import Page from '../+page.svelte';

const STAMP = '2024-01-01T12:00:00.000Z';

function sharedVan(ownerCurrency: string): Vehicle {
	return {
		id: 'van',
		userId: 'owner-ana',
		make: 'Ford',
		model: 'Transit',
		year: 2021,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		ownerCurrency,
		sharedAccess: { level: 'viewer', sharedBy: 'Ana', shareId: 'share-van' },
		createdAt: STAMP,
		updatedAt: STAMP
	} satisfies Vehicle;
}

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

function vanCurrencyBy(period: TimePeriod): string {
	return period === '7d' ? 'EUR' : 'USD';
}

function answerSummaries(vanCurrency: (period: TimePeriod) => string | undefined) {
	getExpenseSummary.mockImplementation(
		({ vehicleId, period }: { vehicleId?: string; period: TimePeriod }) =>
			Promise.resolve(vehicleId === 'van' ? fuel('van', 40, vanCurrency(period)) : fuel('own', 100))
	);
}

function changePeriod(period: TimePeriod) {
	(heroProps['onPeriodChange'] as (p: TimePeriod) => void)(period);
}

function vanRow(): VehicleRow | undefined {
	return (rowProps['rows'] as VehicleRow[] | undefined)?.find(row => row.id === 'van');
}

async function settle() {
	await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
	heroProps = {};
	rowProps = {};
	getVehicles.mockReset();
	getExpenseSummary.mockReset();
});

describe('dashboard owner currency follows the summaries', () => {
	test("a period whose summary is in a new owner currency reloads the vehicle list once, so the car's row shows it", async () => {
		getVehicles.mockResolvedValueOnce([sharedVan('USD')]).mockResolvedValueOnce([sharedVan('EUR')]);
		answerSummaries(vanCurrencyBy);
		render(Page);
		await waitFor(() => expect(vanRow()?.currency).toBe('USD'));
		expect(getVehicles).toHaveBeenCalledTimes(1);

		changePeriod('7d');

		await waitFor(() => expect(vanRow()?.currency).toBe('EUR'));
		await settle();
		expect(getVehicles).toHaveBeenCalledTimes(2);
		expect(getVehicles).toHaveBeenLastCalledWith({ includeShared: true });
	});

	test('a period whose summaries match the listed currencies does not reload the vehicle list', async () => {
		getVehicles.mockResolvedValue([sharedVan('USD')]);
		answerSummaries(() => 'USD');
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));

		changePeriod('7d');
		await waitFor(() => expect(heroProps['period']).toBe('7d'));
		await settle();

		expect(getVehicles).toHaveBeenCalledTimes(1);
		expect(vanRow()?.currency).toBe('USD');
	});

	test('summaries from an older backend, without a currency, do not reload the vehicle list', async () => {
		getVehicles.mockResolvedValue([sharedVan('JPY')]);
		answerSummaries(() => undefined);
		render(Page);
		await waitFor(() => expect(vanRow()?.currency).toBe('JPY'));

		changePeriod('7d');
		await waitFor(() => expect(heroProps['period']).toBe('7d'));
		await settle();

		expect(getVehicles).toHaveBeenCalledTimes(1);
	});
});
