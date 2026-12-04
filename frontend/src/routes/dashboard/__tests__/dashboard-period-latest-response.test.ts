import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';

const nav = vi.hoisted(() => ({
	url: new URL('http://localhost/dashboard'),
	goto: vi.fn((_url: string, _options?: object) => Promise.resolve())
}));
vi.mock('$app/navigation', () => ({ goto: nav.goto }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return nav.url;
		}
	}
}));

let heroProps: Record<string, unknown> = {};
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/DashboardHero.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		heroProps = props;
	}
}));
let sharedProps: Record<string, unknown> = {};
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		sharedProps = props;
	}
}));
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () =>
			Promise.resolve([{ id: 's1', status: 'pending', vehicleName: 'Van', level: 'viewer' }]),
		listNotifications: () => Promise.resolve([])
	}
}));

const getExpenseSummary = vi.fn();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () =>
			Promise.resolve([{ id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 } as Vehicle])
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

function summaryOf(total: number): ExpenseSummary {
	return {
		totalAmount: total,
		expenseCount: 1,
		recentAmount: total,
		monthlyAverage: total,
		categoryBreakdown: [{ category: 'misc', amount: total, count: 1 }],
		monthlyTrend: [],
		costBuckets: { ownershipTotal: 0, runningTotal: total, previous: null, byVehicle: [] }
	};
}

const TOTALS: Record<TimePeriod, number> = { '7d': 7, '30d': 30, '90d': 90, '1y': 365, all: 999 };

function changePeriod(period: TimePeriod) {
	(heroProps['onPeriodChange'] as (p: TimePeriod) => void)(period);
}

beforeEach(() => {
	heroProps = {};
	getExpenseSummary.mockReset();
	nav.goto.mockClear();
	nav.url = new URL('http://localhost/dashboard');
	history.replaceState(null, '', '/dashboard');
});

describe('dashboard period switch', () => {
	test('opens on the period the URL names, and a change replaces the URL', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) =>
			Promise.resolve(summaryOf(TOTALS[period]))
		);
		nav.url = new URL('http://localhost/dashboard?period=90d');
		history.replaceState(null, '', '/dashboard?period=90d');
		render(Page);

		await waitFor(() => expect(heroProps['total']).toBe(90));
		expect(heroProps['period']).toBe('90d');
		changePeriod('1y');
		expect(nav.goto).toHaveBeenLastCalledWith('/dashboard?period=1y', {
			replace: true,
			reset: false
		});
		changePeriod('30d');
		expect(nav.goto).toHaveBeenLastCalledWith('/dashboard', { replace: true, reset: false });
	});

	test('a period that fails to load puts the URL back with the picker', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) =>
			period === '1y' ? Promise.reject(new Error('offline')) : Promise.resolve(summaryOf(30))
		);
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(30));

		history.replaceState(null, '', '/dashboard?period=1y');
		changePeriod('1y');

		await waitFor(() => expect(heroProps['period']).toBe('30d'));
		expect(nav.goto).toHaveBeenLastCalledWith('/dashboard', { replace: true, reset: false });
	});

	test('the hero opens on the last 30 days', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) =>
			Promise.resolve(summaryOf(TOTALS[period]))
		);
		render(Page);

		await waitFor(() => expect(heroProps['total']).toBe(30));
		expect(heroProps['period']).toBe('30d');
	});

	test('an older period response that arrives last does not overwrite the newer one', async () => {
		let resolveSlow: (s: ExpenseSummary) => void = () => {};
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) => {
			if (period === '7d') return new Promise<ExpenseSummary>(resolve => (resolveSlow = resolve));
			return Promise.resolve(summaryOf(TOTALS[period]));
		});
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(30));

		changePeriod('7d');
		changePeriod('1y');
		await waitFor(() => expect(heroProps['total']).toBe(365));

		resolveSlow(summaryOf(7));
		await new Promise(resolve => setTimeout(resolve, 0));

		expect(heroProps['period']).toBe('1y');
		expect(heroProps['total']).toBe(365);
	});

	test('a failed switch puts the chip back on the period whose numbers are shown', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) => {
			if (period === '7d') return Promise.reject(new Error('offline'));
			return Promise.resolve(summaryOf(TOTALS[period]));
		});
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(30));
		changePeriod('1y');
		await waitFor(() => expect(heroProps['total']).toBe(365));

		changePeriod('7d');

		await waitFor(() => expect(heroProps['period']).toBe('1y'));
		expect(heroProps['total']).toBe(365);
	});

	test('when a pending switch is overtaken by one that fails, the chip returns to the shown period', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) => {
			if (period === '7d') return new Promise<ExpenseSummary>(() => {});
			if (period === '90d') return Promise.reject(new Error('offline'));
			return Promise.resolve(summaryOf(TOTALS[period]));
		});
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(30));

		changePeriod('7d');
		changePeriod('90d');

		await waitFor(() => expect(heroProps['period']).toBe('30d'));
		expect(heroProps['total']).toBe(30);
	});

	test('a full reload while a switch is still in flight frees the period chip', async () => {
		getExpenseSummary.mockImplementation(({ period }: { period: TimePeriod }) => {
			if (period === '7d') return new Promise<ExpenseSummary>(() => {});
			return Promise.resolve(summaryOf(TOTALS[period]));
		});
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(30));

		changePeriod('7d');
		await waitFor(() => expect(heroProps['isUpdating']).toBe(true));
		(sharedProps['onAccepted'] as () => void)();

		await waitFor(() => expect(heroProps['isUpdating']).toBe(false));
	});
});
