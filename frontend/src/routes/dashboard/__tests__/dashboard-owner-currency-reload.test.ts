import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

let heroProps: Record<string, unknown> = {};
let rowsProps: Record<string, unknown> = {};
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/DashboardHero.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		heroProps = props;
	}
}));
vi.mock('#lib/components/dashboard/VehicleRowsCard.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		rowsProps = props;
	}
}));
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({ default: () => {} }));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () => Promise.resolve([]),
		listNotifications: () => Promise.resolve([])
	}
}));

const getVehicles = vi.fn();
const getExpenseSummary = vi.fn();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: (...args: unknown[]) => getVehicles(...args),
		getPhotoThumbnailUrl: () => ''
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseCount: () => Promise.resolve(0),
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

function summaryOf(total: number, currency: string): ExpenseSummary {
	return {
		totalAmount: total,
		expenseCount: 1,
		recentAmount: total,
		monthlyAverage: total,
		categoryBreakdown: [{ category: 'fuel', amount: total, count: 1 }],
		monthlyTrend: [],
		costBuckets: { ownershipTotal: 0, runningTotal: total, previous: null, byVehicle: [] },
		currency
	};
}

function van(ownerCurrency: string): Vehicle {
	return {
		id: 'van',
		make: 'Ford',
		model: 'Transit',
		year: 2021,
		ownerCurrency,
		sharedAccess: { sharedBy: 'Sam' }
	} as unknown as Vehicle;
}

let vanCurrency = 'USD';

function changePeriod(period: TimePeriod) {
	(heroProps['onPeriodChange'] as (p: TimePeriod) => void)(period);
}

function vanRowCurrency() {
	const rows = rowsProps['rows'] as Array<{ id: string; currency?: string }>;
	return rows.find(row => row.id === 'van')?.currency;
}

beforeEach(() => {
	heroProps = {};
	rowsProps = {};
	vanCurrency = 'USD';
	getVehicles.mockReset();
	getVehicles.mockImplementation(() => Promise.resolve([van(vanCurrency)]));
	getExpenseSummary.mockReset();
	getExpenseSummary.mockImplementation(({ vehicleId }: { vehicleId?: string }) =>
		Promise.resolve(vehicleId ? summaryOf(40, vanCurrency) : summaryOf(100, 'USD'))
	);
});

describe('dashboard after a shared car owner changes currency', () => {
	test('a period change whose summary reports a new currency reloads the vehicle list once', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));
		expect(getVehicles).toHaveBeenCalledTimes(1);
		expect(vanRowCurrency()).toBe('USD');

		vanCurrency = 'EUR';
		changePeriod('7d');

		await waitFor(() => expect(vanRowCurrency()).toBe('EUR'));
		expect(heroProps['total']).toBe(100);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);
		expect(getVehicles).toHaveBeenCalledTimes(2);
	});

	test('a period change in the same currency leaves the vehicle list alone', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));

		changePeriod('7d');

		await waitFor(() => expect(heroProps['period']).toBe('7d'));
		await waitFor(() => expect(heroProps['isUpdating']).toBe(false));
		expect(getVehicles).toHaveBeenCalledTimes(1);
	});

	test('a reload that still lists the old currency is not retried', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));
		getVehicles.mockImplementation(() => Promise.resolve([van('USD')]));

		vanCurrency = 'EUR';
		changePeriod('7d');

		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(getVehicles).toHaveBeenCalledTimes(2);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);
	});
});
