import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
import { DEFAULT_EXPLORE, type ExploreQuery } from '../query-state';

const state = vi.hoisted(() => ({
	mobile: false,
	chart: null as null | { data: Array<{ label: string }>; yAxisFormat: (_v: string) => string }
}));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('https://vroom.test/analytics') } }));
vi.mock('#lib/hooks/is-mobile.svelte.ts', () => ({
	IsMobile: class {
		get current() {
			return state.mobile;
		}
	}
}));
vi.mock('../explore-bar-chart.ts', () => ({ PlainBarChart: () => {} }));
vi.mock('../explore-line-chart.ts', () => ({ AppLineChart: () => {} }));
vi.mock('../explore-ranking-chart.ts', () => ({
	AppBarChart: (_anchor: unknown, props: NonNullable<typeof state.chart>) => {
		state.chart = props;
	}
}));

const response = {
	metric: 'cost',
	unit: 'USD',
	interval: 'month',
	groupBy: 'vehicle',
	range: { start: 0, end: 1 },
	buckets: ['all'],
	series: [
		{ key: 'v1', label: 'Daily', values: [300] },
		{ key: 'v2', label: 'Daily', values: [200] },
		{ key: 'v3', label: 'Weekend car', values: [100] }
	],
	totals: { value: 600, perBucket: 600, perDistance: 0.5, distance: 1200 },
	compare: null
} as unknown as AnalyticsQueryResponse;

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => Promise.resolve(response),
		insights: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

const ExploreTab = (await import('../ExploreTab.svelte')).default;

const RANKING: ExploreQuery = { ...DEFAULT_EXPLORE, per: 'none', split: 'vehicle' };
const cars = [
	{ id: 'v1', name: 'Daily', meta: '2020 Honda Civic' },
	{ id: 'v2', name: 'Daily', meta: '2020 Honda Civic · Shared by Alex' },
	{ id: 'v3', name: 'Weekend car', meta: '2019 Mazda MX-5' }
];

async function chart() {
	render(ExploreTab, {
		query: RANKING,
		onQueryChange: () => {},
		dateRange: { startDate: 1, endDate: 2, ytdStart: 1 } as never,
		cars
	});
	await waitFor(() => expect(state.chart?.data).toHaveLength(3));
	return state.chart as NonNullable<typeof state.chart>;
}

afterEach(() => {
	cleanup();
	state.chart = null;
	state.mobile = false;
});

describe('ranking rows for cars that share a name', () => {
	test('use the same "Name (details)" as the car chips', async () => {
		const { data } = await chart();
		expect(data.map(row => row.label)).toEqual([
			'Daily (2020 Honda Civic)',
			'Daily (2020 Honda Civic · Shared by Alex)',
			'Weekend car'
		]);
	});

	test('keep the part that tells them apart on a phone', async () => {
		state.mobile = true;
		const { data, yAxisFormat } = await chart();
		const ticks = data.map(row => yAxisFormat(row.label));
		expect(ticks[0]).toContain('2020 Honda Civic');
		expect(ticks[1]).toContain('Shared by Alex');
		expect(new Set(ticks).size).toBe(3);
	});
});

describe('ranking ticks that still match on a phone', () => {
	test('are numbered by their place in the ranking', async () => {
		state.mobile = true;
		const original = { series: response.series, cars: [...cars] };
		response.series = [
			{ key: 'v1', label: 'Daily', values: [100] },
			{ key: 'v2', label: 'Daily', values: [300] },
			{ key: 'v3', label: 'Weekend car', values: [200] }
		] as typeof response.series;
		cars[0] = { ...cars[0]!, meta: 'Hatchbackfamilyedition2020' };
		cars[1] = { ...cars[1]!, meta: 'Hatchbackfamilyedition2021' };
		try {
			const { data, yAxisFormat } = await chart();
			expect(data.map(row => yAxisFormat(row.label))).toEqual([
				'Daily #1',
				'Weekend car',
				'Daily #3'
			]);
		} finally {
			response.series = original.series;
			cars.splice(0, cars.length, ...original.cars);
		}
	});

	test('stay different for two cars with the same name and details', async () => {
		state.mobile = true;
		const original = [...cars];
		cars[1] = { ...cars[1]!, meta: '2020 Honda Civic' };
		try {
			const { data, yAxisFormat } = await chart();
			const ticks = data.map(row => yAxisFormat(row.label));
			expect(new Set(ticks).size).toBe(3);
			expect(ticks.every(tick => tick.length <= 20)).toBe(true);
			expect(ticks.slice(0, 2)).toEqual(['Daily #1', 'Daily #2']);
		} finally {
			cars.splice(0, cars.length, ...original);
		}
	});

	test('keep the numbered full label on a wide screen when it fits', async () => {
		const original = [...cars];
		cars[1] = { ...cars[1]!, meta: '2020 Honda Civic' };
		try {
			const { data, yAxisFormat } = await chart();
			expect(data.map(row => yAxisFormat(row.label)).slice(0, 2)).toEqual([
				'Daily (2020 Honda Civic) (1)',
				'Daily (2020 Honda Civic) (2)'
			]);
		} finally {
			cars.splice(0, cars.length, ...original);
		}
	});
});
