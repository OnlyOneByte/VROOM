import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { DEFAULT_EXPLORE, type ExploreQuery } from '../query-state';
import { chunkLoadOrder } from '../../../../../test-utils/chunk-load-order.ts';

const mocks = vi.hoisted(() => ({
	panelRequested: vi.fn(),
	panelRendered: vi.fn(),
	failures: { left: 0 }
}));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('https://vroom.test/analytics') } }));
vi.mock('../explore-bar-chart.ts', () => ({ PlainBarChart: () => {} }));
vi.mock('../explore-line-chart.ts', () => ({ AppLineChart: () => {} }));
vi.mock('../explore-ranking-chart.ts', () => ({ AppBarChart: () => {} }));
vi.mock('../DrillPanel.svelte', () => {
	mocks.panelRequested();
	if (mocks.failures.left > 0) {
		mocks.failures.left--;
		throw new Error('chunk failed to load');
	}
	return { default: (_anchor: unknown, props: unknown) => mocks.panelRendered(props) };
});

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () =>
			Promise.resolve({
				metric: 'cost',
				unit: 'USD',
				interval: 'month',
				groupBy: 'category',
				range: { start: 0, end: 1 },
				buckets: ['2025-01', '2025-02'],
				series: [{ key: 'fuel', label: 'Fuel', values: [100, 50] }],
				totals: { value: 150, perBucket: 75, perDistance: 0.5, distance: 300 },
				compare: null
			} as unknown as AnalyticsQueryResponse),
		insights: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

const ExploreTab = (await import('../ExploreTab.svelte')).default;

const SELECTED: ExploreQuery = { ...DEFAULT_EXPLORE, sel: '2025-01' };
const props = (query: ExploreQuery, onQueryChange = vi.fn()) => ({
	query,
	onQueryChange,
	dateRange: { startDate: 1, endDate: 2, ytdStart: 1 } as never
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	mocks.panelRequested.mockClear();
	mocks.panelRendered.mockClear();
});

describe('the drill panel', chunkLoadOrder, () => {
	test('is not fetched until a point is picked', async () => {
		render(ExploreTab, props(DEFAULT_EXPLORE));
		await new Promise(r => setTimeout(r, 50));
		expect(mocks.panelRequested).not.toHaveBeenCalled();
	});

	test('a failed load says so and clears the pick', async () => {
		mocks.failures.left = 1;
		const notify = vi.spyOn(appStore, 'addNotification').mockImplementation(() => '');
		const onQueryChange = vi.fn();
		render(ExploreTab, props(SELECTED, onQueryChange));
		await waitFor(() =>
			expect(notify).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					message: expect.stringMatching(/^Couldn't open the details\. /)
				})
			)
		);
		expect(onQueryChange).toHaveBeenCalledWith(expect.objectContaining({ sel: undefined }));
		expect(mocks.panelRendered).not.toHaveBeenCalled();
	}, 20_000);

	test('opens for a picked point', async () => {
		render(ExploreTab, props(SELECTED));
		await waitFor(() =>
			expect(mocks.panelRendered).toHaveBeenCalledWith(expect.objectContaining({ open: true }))
		);
	}, 20_000);
});
