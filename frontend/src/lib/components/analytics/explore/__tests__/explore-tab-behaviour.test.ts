import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { AnalyticsBucketItems, AnalyticsQueryResponse } from '#lib/types/index.ts';
import { DEFAULT_EXPLORE, queryCache, type ExploreQuery } from '../query-state';

const mocks = vi.hoisted(() => ({
	query: vi.fn(),
	queryItems: vi.fn()
}));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('https://vroom.test/analytics') } }));
vi.mock('../explore-bar-chart.ts', async () => ({
	AppBarChart: (await import('./stubs/BarChartStub.svelte')).default
}));
vi.mock('../explore-line-chart.ts', async () => ({
	AppLineChart: (await import('./stubs/LineChartStub.svelte')).default
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: (...args: unknown[]) => mocks.query(...args),
		queryItems: (...args: unknown[]) => mocks.queryItems(...args),
		insights: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

const ExploreTab = (await import('../ExploreTab.svelte')).default;
const { live } = await import('./stubs/chart-registry');

interface Request {
	metric: string;
	energy?: string;
	interval: string;
	groupBy: string;
	include: string;
	start: number;
	end: number;
	vehicleIds?: string[];
}

const RANGE = { start: 1733011200, end: 1741000000 };
const SERIES: Record<string, Array<{ key: string; label: string }>> = {
	none: [{ key: 'total', label: 'Total' }],
	category: [
		{ key: 'fuel', label: 'Fuel' },
		{ key: 'maintenance', label: 'Maintenance' }
	],
	vehicle: [
		{ key: 'civic', label: 'Civic' },
		{ key: 'rav4', label: 'RAV4' }
	],
	fuelType: [{ key: 'gas', label: 'Gas' }],
	tag: [{ key: 'trip', label: 'trip' }]
};

function response(request: Request, values = [100, 50]): AnalyticsQueryResponse {
	const whole = request.interval === 'none';
	return {
		metric: request.metric,
		unit: 'USD',
		interval: request.interval,
		groupBy: request.groupBy,
		range: { start: request.start, end: request.end },
		buckets: whole ? ['total'] : ['2025-01', '2025-02'],
		series: (SERIES[request.groupBy] ?? SERIES['none']!).map((s, i) => ({
			...s,
			values: whole ? [values[0]! + i] : values.map(v => v + i)
		})),
		totals: { value: 150, perBucket: 75, perDistance: 0.5, distance: 300 },
		compare: null
	} as unknown as AnalyticsQueryResponse;
}

const EMPTY_ITEMS: AnalyticsBucketItems = {
	count: 0,
	total: 0,
	categories: [],
	items: [],
	fuel: null,
	others: null
} as unknown as AnalyticsBucketItems;

const ITEMS = {
	count: 2,
	total: 175,
	categories: ['fuel'],
	items: [
		{
			id: 'e1',
			description: 'Costco fill-up',
			category: 'fuel',
			vehicleName: 'Civic',
			date: 1736000000,
			amount: 100
		},
		{
			id: 'e2',
			description: '',
			category: 'fuel',
			vehicleName: 'Civic',
			date: 1736100000,
			amount: 75
		}
	],
	fuel: null,
	others: null
} as unknown as AnalyticsBucketItems;

const DATES = { startDate: RANGE.start, endDate: RANGE.end, ytdStart: RANGE.start };

const settle = async () => {
	for (let i = 0; i < 15; i++) await new Promise(r => setTimeout(r, 0));
};

async function drawn(kind: 'bar' | 'line') {
	await waitFor(() => expect(live(kind).length).toBeGreaterThan(0));
	return live(kind).at(-1)!;
}

const lastRequest = (): Request => mocks.query.mock.calls.at(-1)?.[0] as Request;

function mount(initial: ExploreQuery = DEFAULT_EXPLORE, extra: Record<string, unknown> = {}) {
	const changes: ExploreQuery[] = [];
	let props: Record<string, unknown> = {
		query: initial,
		dateRange: DATES,
		rangeText: 'Last 12 months',
		...extra
	};
	const view = render(ExploreTab, {
		props: {
			...props,
			onQueryChange: (q: ExploreQuery) => {
				changes.push(q);
				props = { ...props, query: q };
				void view.rerender(props);
			}
		} as never
	});
	return {
		changes,
		set: async (next: Record<string, unknown>) => {
			props = { ...props, ...next };
			await view.rerender(props);
			await settle();
		}
	};
}

async function pick(chip: RegExp, option: string) {
	const button = screen.getByRole('button', { name: chip });
	button.focus();
	if (button.getAttribute('aria-expanded') !== 'true') await fireEvent.click(button);
	await settle();
	const menu = document.getElementById(button.getAttribute('aria-controls') ?? '');
	expect(menu, `the ${chip} menu opens`).not.toBeNull();
	await fireEvent.click(within(menu!).getByRole('button', { name: option }));
	await settle();
}

beforeEach(() => {
	queryCache.clear();
	mocks.query.mockReset();
	mocks.query.mockImplementation((request: Request) => Promise.resolve(response(request)));
	mocks.queryItems.mockReset();
	mocks.queryItems.mockResolvedValue(ITEMS);
});
afterEach(() => cleanup());

describe('Explore: metric and split', () => {
	test.each([
		{
			pickMetric: 'Number of expenses',
			pickSplit: 'Tag',
			request: { metric: 'count', groupBy: 'tag' },
			chart: 'bar',
			layout: 'group'
		},
		{
			pickMetric: 'Number of expenses',
			pickSplit: 'Nothing',
			request: { metric: 'count', groupBy: 'none' },
			chart: 'bar',
			layout: undefined
		},
		{
			pickMetric: 'Fuel bought',
			pickSplit: 'Fuel type',
			request: { metric: 'volume', energy: 'fuel', groupBy: 'fuelType' },
			chart: 'bar',
			layout: 'stack'
		},
		{
			pickMetric: 'Cost per mile',
			pickSplit: 'Category',
			request: { metric: 'costPerDistance', groupBy: 'category' },
			chart: 'line',
			layout: undefined
		},
		{
			pickMetric: 'Fuel efficiency',
			pickSplit: 'Nothing',
			request: { metric: 'efficiency', energy: 'fuel', groupBy: 'none' },
			chart: 'line',
			layout: undefined
		}
	])(
		'$pickMetric split by $pickSplit asks for it and draws a $chart chart',
		async ({ pickMetric, pickSplit, request, chart, layout }) => {
			mount();
			await settle();
			await pick(/^Metric/, pickMetric);
			await pick(/^Split by/, pickSplit);

			expect(lastRequest()).toMatchObject({ ...request, interval: 'month' });
			const other = chart === 'bar' ? 'line' : 'bar';
			const shown = await drawn(chart as 'bar' | 'line');
			expect(live(chart as 'bar' | 'line')).toHaveLength(1);
			expect(live(other)).toHaveLength(0);
			if (chart === 'bar') expect(shown['seriesLayout']).toBe(layout);
			expect(shown.series?.map(s => s.sourceKey)).toEqual(SERIES[request.groupBy]!.map(s => s.key));
		}
	);

	test('a split the new metric cannot take falls back to one it can', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, split: 'category' });
		await settle();
		await pick(/^Metric/, 'Distance driven');

		expect(changes.at(-1)).toMatchObject({ metric: 'distance', split: 'none' });
		expect(lastRequest()).toMatchObject({ metric: 'distance', groupBy: 'none' });
	});

	test('splitting by car draws one chart per car on one shared scale', async () => {
		mount();
		await settle();
		await pick(/^Split by/, 'Car');

		expect(lastRequest()).toMatchObject({ groupBy: 'vehicle' });
		const panels = live('bar').filter(p => p.series?.length === 1);
		expect(panels.map(p => p.title)).toEqual(['Civic', 'RAV4']);
		expect(new Set(panels.map(p => JSON.stringify(p['yDomain'])))).toHaveProperty('size', 1);
	});

	test('Whole range ranks the series in a horizontal bar chart', async () => {
		mount();
		await settle();
		await pick(/^By/, 'Whole range');

		expect(lastRequest()).toMatchObject({ interval: 'none' });
		const ranking = live('bar').at(-1);
		expect(ranking?.['orientation']).toBe('horizontal');
		expect((ranking?.['data'] as Array<{ label: string }>).map(r => r.label)).toEqual([
			'Maintenance',
			'Fuel & charging'
		]);
	});
});

describe('Explore: date range', () => {
	test('a new date range asks again for that range and the hero names it', async () => {
		const view = mount();
		await settle();
		expect(lastRequest()).toMatchObject({ start: RANGE.start, end: RANGE.end });

		await view.set({
			dateRange: { startDate: 1700000000, endDate: 1710000000, ytdStart: 1700000000 },
			rangeText: 'Last 3 months'
		});

		expect(lastRequest()).toMatchObject({ start: 1700000000, end: 1710000000 });
		await waitFor(() =>
			expect(document.querySelector('[aria-live="polite"]')?.textContent).toMatch(/last 3 months/i)
		);
	});

	test('going back to an earlier range answers from the cache, with no new request', async () => {
		const view = mount();
		await settle();
		await view.set({ dateRange: { startDate: 1700000000, endDate: 1710000000, ytdStart: 1 } });
		const asked = mocks.query.mock.calls.length;

		await view.set({ dateRange: DATES });

		expect(mocks.query.mock.calls.length).toBe(asked);
	});

	test('an answer for an old range never replaces the newer one', async () => {
		let releaseOld: (r: AnalyticsQueryResponse) => void = () => {};
		mocks.query.mockImplementationOnce(
			(request: Request) =>
				new Promise<AnalyticsQueryResponse>(resolve => {
					releaseOld = () => resolve(response(request, [999, 999]));
				})
		);
		const view = mount();
		await settle();
		await view.set({
			dateRange: { startDate: 1700000000, endDate: 1710000000, ytdStart: 1 },
			rangeText: 'Last 3 months'
		});
		releaseOld(response(lastRequest()));
		await settle();

		const shown = live('bar').at(-1)?.['data'] as Array<Record<string, unknown>>;
		expect(shown.some(row => Object.values(row).includes(999))).toBe(false);
	});
});

describe('Explore: empty and error states', () => {
	test('a range with no data says so and Reset chart goes back to the default view', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve(response(request, [0, 0]))
		);
		const { changes } = mount({ ...DEFAULT_EXPLORE, metric: 'count', split: 'none' });
		await settle();

		expect(screen.getByText('Not enough data yet')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /Reset chart/ }));
		expect(changes.at(-1)).toEqual(DEFAULT_EXPLORE);
	});

	test('a failed first load offers Retry, which draws the chart', async () => {
		mocks.query.mockRejectedValueOnce(new Error('offline'));
		mount();
		await settle();

		expect(screen.getByText("Couldn't load this chart")).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByText("Couldn't load this chart")).toBeNull();
		expect(live('bar').at(-1)?.title).toBeDefined();
	});

	test('a failed update keeps the last chart and says what it still shows', async () => {
		const view = mount();
		await settle();
		mocks.query.mockRejectedValueOnce(new Error('offline'));
		await view.set({ dateRange: { startDate: 1700000000, endDate: 1710000000, ytdStart: 1 } });

		expect(screen.getByText("Couldn't update the chart")).toBeInTheDocument();
		expect(screen.getByText(/It still shows/)).toBeInTheDocument();
		expect(live('bar').at(-1)?.title).toBeDefined();
	});
});

describe('Explore: drill into a bar', () => {
	async function openFuelJanuary() {
		const view = mount();
		await settle();
		const chart = await drawn('bar');
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		const label = (chart['data'] as Array<{ label: string }>)[0]!.label;
		chart.onSelect!({ label }, fuel.key);
		await settle();
		return { ...view, label };
	}

	test('selecting a bar puts the bucket and segment in the query and opens the drill panel', async () => {
		const { changes, label } = await openFuelJanuary();

		expect(changes.at(-1)).toMatchObject({ sel: '2025-01', seg: 'fuel' });
		const panel = await screen.findByRole('dialog');
		expect(within(panel).getByText(`${label} · Fuel & charging`)).toBeInTheDocument();
		expect(mocks.queryItems).toHaveBeenCalledWith(
			expect.objectContaining({ groupBy: 'category', keys: ['fuel'], metric: 'cost' })
		);
		expect(within(panel).getByText('Costco fill-up')).toBeInTheDocument();
		expect(within(panel).getByText(/from 2 expenses/)).toBeInTheDocument();
		const link = within(panel).getByRole('link', { name: /Open in Expenses/ });
		const href = new URL(link.getAttribute('href') ?? '', 'https://vroom.test');
		expect(href.pathname).toBe('/expenses');
		expect(Object.fromEntries(href.searchParams)).toMatchObject({
			category: 'fuel',
			startDate: '2025-01-01',
			endDate: '2025-01-31'
		});
	});

	test('closing the drill panel clears the selection from the query', async () => {
		const { changes } = await openFuelJanuary();
		await screen.findByRole('dialog');

		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await settle();

		expect(changes.at(-1)).toMatchObject({ sel: undefined, seg: undefined });
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	});

	test('choosing another part while the panel is open loads that part’s expenses', async () => {
		const view = mount();
		const chart = await drawn('bar');
		chart.onSelect!({ label: (chart['data'] as Array<{ label: string }>)[0]!.label }, null);
		const panel = await screen.findByRole('dialog');
		await settle();
		expect(mocks.queryItems).toHaveBeenCalledTimes(1);
		expect(mocks.queryItems.mock.calls[0]?.[0]).toMatchObject({ keys: undefined });

		const parts = within(panel).getByRole('list', { name: 'Split of this period' });
		await fireEvent.click(within(parts).getAllByRole('button', { name: 'Details' })[1]!);
		await settle();

		expect(view.changes.at(-1)).toMatchObject({ seg: 'fuel' });
		expect(mocks.queryItems).toHaveBeenCalledTimes(2);
		expect(mocks.queryItems.mock.calls[1]?.[0]).toMatchObject({ keys: ['fuel'] });
	});

	test('closing and opening the same bar again loads its expenses again', async () => {
		const view = await openFuelJanuary();
		await screen.findByRole('dialog');
		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await settle();
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

		const chart = await drawn('bar');
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		chart.onSelect!({ label: view.label }, fuel.key);
		await screen.findByRole('dialog');
		await settle();

		expect(mocks.queryItems).toHaveBeenCalledTimes(2);
	});

	test('a bucket with no expenses says so and offers no Expenses link', async () => {
		mocks.queryItems.mockResolvedValue(EMPTY_ITEMS);
		await openFuelJanuary();
		const panel = await screen.findByRole('dialog');

		expect(within(panel).getByText('No expenses in this period.')).toBeInTheDocument();
		expect(within(panel).queryByRole('link', { name: /Open in Expenses/ })).toBeNull();
	});

	test('opening the drill panel asks for its expenses once', async () => {
		await openFuelJanuary();
		await screen.findByRole('dialog');
		expect(mocks.queryItems).toHaveBeenCalledTimes(1);
	});

	test('a failed expense list offers Retry, which loads it', async () => {
		mocks.queryItems.mockRejectedValueOnce(new Error('offline'));
		await openFuelJanuary();
		const panel = await screen.findByRole('dialog');

		expect(within(panel).getByText("Couldn't load these expenses")).toBeInTheDocument();
		await fireEvent.click(within(panel).getByRole('button', { name: 'Retry' }));
		await settle();
		expect(within(panel).getByText('Costco fill-up')).toBeInTheDocument();
	});

	test('a whole-bucket selection lists each part, and Details narrows to one', async () => {
		const view = mount();
		await settle();
		const chart = await drawn('bar');
		chart.onSelect!({ label: (chart['data'] as Array<{ label: string }>)[0]!.label }, null);
		await settle();
		const panel = await screen.findByRole('dialog');
		const parts = within(panel).getByRole('list', { name: 'Split of this period' });
		expect(
			within(parts)
				.getAllByRole('listitem')
				.map(li => li.textContent)
		).toEqual([expect.stringContaining('Maintenance'), expect.stringContaining('Fuel & charging')]);

		await fireEvent.click(within(parts).getAllByRole('button', { name: 'Details' })[1]!);
		expect(view.changes.at(-1)).toMatchObject({ sel: '2025-01', seg: 'fuel' });
	});
});

describe('Explore: comparisons, legend and per-car averages', () => {
	test('comparing with the period before draws this period against it', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve({
				...response(request),
				compare: {
					range: RANGE,
					buckets: ['2024-12', '2025-01'],
					series: [{ key: 'total', label: 'Total', values: [80, 40] }],
					totals: { value: 120, perBucket: 60, perDistance: 0.4, distance: 300 }
				}
			})
		);
		mount();
		await settle();
		await pick(/^Compare/, 'The period before');

		expect(lastRequest()).toMatchObject({ compare: 'prevPeriod', groupBy: 'none' });
		const chart = await drawn('line');
		expect(chart['y']).toEqual(['current', 'previous']);
		expect(chart['band']).toEqual({ from: 'previous', to: 'current' });
		expect((chart['data'] as Array<Record<string, unknown>>)[0]).toMatchObject({
			current: 100,
			previous: 80
		});
	});

	test('with nothing to compare against it says so and draws only this period', async () => {
		mount();
		await settle();
		await pick(/^Compare/, 'The year before');

		expect(screen.getByText(/There is no data for the year before/)).toBeInTheDocument();
		expect(live('line').at(-1)?.['y']).toEqual(['current']);
	});

	test('hiding a series from the legend puts it in the query and clears the selection', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, sel: '2025-01' });
		await settle();
		const chart = await drawn('bar');
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		(chart['onToggleSeries'] as (key: string) => void)(fuel.key);
		await settle();

		expect(changes.at(-1)).toMatchObject({ hide: ['fuel'], sel: undefined, seg: undefined });
		expect(live('bar').at(-1)?.['hiddenKeys']).toEqual([fuel.key]);
	});

	test('a hidden series can be shown again from the legend', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, hide: ['fuel'] });
		const chart = await drawn('bar');
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		expect(chart['hiddenKeys']).toEqual([fuel.key]);

		(chart['onToggleSeries'] as (key: string) => void)(fuel.key);
		await settle();

		expect(changes.at(-1)).toMatchObject({ hide: [] });
		expect((await drawn('bar'))['hiddenKeys']).toEqual([]);
	});

	test('selecting a row of the ranking drills into that series over the whole range', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, per: 'none' });
		await settle();
		const ranking = await drawn('bar');
		(ranking.onSelect as (row: Record<string, unknown>) => void)({ label: 'Maintenance' });
		await settle();

		expect(changes.at(-1)).toMatchObject({ sel: 'total', seg: 'maintenance' });
		expect(await screen.findByRole('dialog')).toBeInTheDocument();
	});

	test('each car on its own asks for every car’s average, and a failed one can be retried', async () => {
		mocks.query.mockImplementation((request: Request & { compare?: string }) =>
			request.interval === 'none' && mocks.query.mock.calls.length < 3
				? Promise.reject(new Error('offline'))
				: Promise.resolve(response(request))
		);
		mount({ ...DEFAULT_EXPLORE, metric: 'costPerDistance', split: 'vehicle', compare: 'cars' });
		await settle();

		const asked = mocks.query.mock.calls.map(c => (c[0] as Request).interval);
		expect(asked).toEqual(expect.arrayContaining(['month', 'none']));
		expect(screen.getByText("Couldn't work out each car's average")).toBeInTheDocument();
		expect(live('line').map(p => p['description'])).toContain('Average not available');

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByText("Couldn't work out each car's average")).toBeNull();
		expect(live('line').at(-1)?.['description']).toMatch(/^Average /);
	});
});
