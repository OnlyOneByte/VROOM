import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
import { DEFAULT_EXPLORE, type ExploreQuery } from '../query-state';
import { chunkLoadOrder } from '../../../../../test-utils/chunk-load-order.ts';

const mocks = vi.hoisted(() => ({ rankingRequested: vi.fn(), failures: { left: 0 } }));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('https://vroom.test/analytics') } }));
vi.mock('../explore-bar-chart.ts', () => ({ PlainBarChart: () => {} }));
vi.mock('../explore-line-chart.ts', () => ({ AppLineChart: () => {} }));
vi.mock('../explore-ranking-chart.ts', () => {
	mocks.rankingRequested();
	if (mocks.failures.left > 0) {
		mocks.failures.left--;
		throw new Error('chunk failed to load');
	}
	return { AppBarChart: () => {} };
});

function response(metric: string): AnalyticsQueryResponse {
	return {
		metric,
		unit: 'USD',
		interval: 'month',
		groupBy: 'category',
		range: { start: 0, end: 1 },
		buckets: ['2025-01', '2025-02'],
		series: [{ key: 'fuel', label: 'Fuel', values: [100, 50] }],
		totals: { value: 150, perBucket: 75, perDistance: 0.5, distance: 300 },
		compare: null
	} as unknown as AnalyticsQueryResponse;
}

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: (request: { metric: string }) => Promise.resolve(response(request.metric)),
		insights: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

const ExploreTab = (await import('../ExploreTab.svelte')).default;

const RANKING: ExploreQuery = { ...DEFAULT_EXPLORE, per: 'none' };
const props = (query: ExploreQuery) => ({
	query,
	onQueryChange: () => {},
	dateRange: { startDate: 1, endDate: 2, ytdStart: 1 } as never
});

afterEach(() => {
	cleanup();
	mocks.rankingRequested.mockClear();
});

describe('the ranking chart', chunkLoadOrder, () => {
	test('is fetched ahead on first use of the tab', async () => {
		mocks.failures.left = 1;
		render(ExploreTab, props(DEFAULT_EXPLORE));
		const options = await screen.findByRole('group', { name: 'Chart options' });
		await new Promise(r => setTimeout(r, 50));
		expect(mocks.rankingRequested).not.toHaveBeenCalled();

		await fireEvent.pointerDown(options);
		await waitFor(() => expect(mocks.rankingRequested).toHaveBeenCalledTimes(1));
		expect(screen.queryByText("Couldn't load this chart")).toBeNull();
	}, 20_000);

	test('a failed load offers a retry that loads the chart again without reloading', async () => {
		mocks.failures.left = 1;
		render(ExploreTab, props(RANKING));
		expect(await screen.findByText("Couldn't load this chart")).toBeInTheDocument();
		expect(mocks.rankingRequested).toHaveBeenCalledTimes(1);

		await fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
		await waitFor(() => expect(screen.queryByText("Couldn't load this chart")).toBeNull());
		expect(mocks.rankingRequested).toHaveBeenCalledTimes(2);
		expect(screen.queryByLabelText('Loading the chart')).toBeNull();
	}, 20_000);
});
