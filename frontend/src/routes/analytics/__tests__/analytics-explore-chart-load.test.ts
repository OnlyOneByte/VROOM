import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { AnalyticsQueryResponse } from '#lib/types/index.ts';

const mocks = vi.hoisted(() => ({
	barRequested: vi.fn(),
	lineRequested: vi.fn(),
	barFails: true,
	countPending: false,
	url: new URL('https://vroom.test/analytics')
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseCount: () => (mocks.countPending ? new Promise(() => {}) : Promise.resolve(1))
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return mocks.url;
		}
	}
}));
vi.mock('#lib/components/analytics/fuel/FuelStatsTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/analytics/explore/explore-bar-chart.ts', () => {
	mocks.barRequested();
	if (mocks.barFails) throw new Error('chunk failed to load');
	return { AppBarChart: () => {} };
});
vi.mock('#lib/components/analytics/explore/explore-line-chart.ts', () => {
	mocks.lineRequested();
	return { AppLineChart: () => {} };
});
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));

const RESPONSE = {
	metric: 'cost',
	unit: 'USD',
	interval: 'month',
	groupBy: 'category',
	range: { start: 0, end: 1 },
	buckets: ['2025-01', '2025-02'],
	series: [{ key: 'fuel', label: 'Fuel', values: [100, 50] }],
	totals: { value: 150, perBucket: 75, perDistance: null, distance: 0 },
	compare: null
} as unknown as AnalyticsQueryResponse;

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => Promise.resolve(RESPONSE),
		insights: () => new Promise(() => {}),
		getSummary: () =>
			Promise.resolve({
				quickStats: {
					vehicleCount: 1,
					ytdSpending: 10,
					avgEfficiency: null,
					costPerDistance: null,
					fleetHealthScore: 50,
					units: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
				},
				fuelStats: null,
				fuelAdvanced: null
			})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

import Page from '../+page.svelte';

await import('#lib/components/analytics/explore/ExploreTab.svelte');

beforeEach(() => {
	mocks.barFails = true;
	mocks.countPending = false;
	mocks.barRequested.mockClear();
	mocks.lineRequested.mockClear();
});

describe("Explore's chart code", () => {
	test('a bar view prefetches the bar chart once, and a failed prefetch is silent', async () => {
		mocks.countPending = true;
		const { unmount } = render(Page);

		await waitFor(() => expect(mocks.barRequested).toHaveBeenCalledTimes(1));
		await new Promise(r => setTimeout(r, 50));
		expect(mocks.barRequested).toHaveBeenCalledTimes(1);
		expect(mocks.lineRequested).not.toHaveBeenCalled();
		expect(screen.queryByText("Couldn't load this chart")).toBeNull();
		unmount();
	});

	test('a failed bar chart load shows one error card, and Retry loads it exactly once more', async () => {
		render(Page);

		expect(await screen.findByText("Couldn't load this chart")).toBeInTheDocument();
		expect(screen.getAllByText("Couldn't load this chart")).toHaveLength(1);
		const failedLoads = mocks.barRequested.mock.calls.length;
		mocks.barFails = false;
		await fireEvent.click(screen.getByRole('button', { name: /Retry/ }));

		await waitFor(() => expect(screen.queryByText("Couldn't load this chart")).toBeNull());
		await waitFor(() => expect(screen.queryByLabelText('Loading the chart')).toBeNull());
		expect(mocks.barRequested).toHaveBeenCalledTimes(failedLoads + 1);
		expect(mocks.lineRequested).not.toHaveBeenCalled();
	});
});
