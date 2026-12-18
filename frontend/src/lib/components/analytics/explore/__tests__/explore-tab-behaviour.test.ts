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
	PlainBarChart: (await import('./stubs/BarChartStub.svelte')).default
}));
vi.mock('../explore-ranking-chart.ts', async () => ({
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
		bucketShares: whole ? [1] : [1, 1],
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

function mount(
	initial: ExploreQuery = DEFAULT_EXPLORE,
	extra: Record<string, unknown> = {},
	{ deferred = false } = {}
) {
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
				if (deferred) setTimeout(() => void view.rerender(props), 0);
				else void view.rerender(props);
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

	test('Reset chart moves focus to the chart options, so it is not lost with the empty state', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve(response(request, request.metric === 'count' ? [0, 0] : [100, 50]))
		);
		mount({ ...DEFAULT_EXPLORE, metric: 'count', split: 'none' });
		await settle();
		const reset = screen.getByRole('button', { name: /Reset chart/ });
		reset.focus();
		await fireEvent.click(reset);
		await settle();

		const options = screen.getByRole('group', { name: 'Chart options' });
		expect(options.contains(document.activeElement)).toBe(true);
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
					bucketShares: [1, 1],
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

	test('a link that hides every series still draws them all, never a blank chart', async () => {
		mount({ ...DEFAULT_EXPLORE, hide: ['fuel', 'maintenance'] });
		const chart = await drawn('bar');

		expect(chart.series?.length).toBe(2);
		expect(chart['hiddenKeys']).toEqual([]);
	});

	test('after a link that hides every series, a legend click hides just that one', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, hide: ['fuel', 'maintenance'] });
		const chart = await drawn('bar');
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		(chart['onToggleSeries'] as (key: string) => void)(fuel.key);
		await settle();

		expect(changes.at(-1)).toMatchObject({ hide: ['fuel'] });
	});

	test('a series with no key, such as Untagged, can be hidden from the legend', async () => {
		mocks.query.mockImplementation((request: Request) => {
			const base = response(request);
			return Promise.resolve({
				...base,
				series: [{ key: '', label: 'Untagged', values: [20, 10] }, ...base.series]
			});
		});
		const { changes } = mount({ ...DEFAULT_EXPLORE, metric: 'count', split: 'tag' });
		const chart = await drawn('bar');
		const untagged = chart.series!.find(s => s.sourceKey === '')!;
		(chart['onToggleSeries'] as (key: string) => void)(untagged.key);
		await settle();

		expect(changes.at(-1)).toMatchObject({ hide: [''] });
		expect(live('bar').at(-1)?.['hiddenKeys']).toEqual([untagged.key]);
	});

	test('a car with no value ranks last as no data instead of zero', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve({
				...response(request),
				series: [
					{ key: 'civic', label: 'Civic', values: [null] },
					{ key: 'rav4', label: 'RAV4', values: [0.12] }
				]
			})
		);
		mount({ ...DEFAULT_EXPLORE, metric: 'costPerDistance', per: 'none', split: 'vehicle' });
		const ranking = await drawn('bar');

		expect(ranking['data']).toEqual([
			{ label: 'RAV4', value: 0.12, sourceKey: 'rav4' },
			{ label: 'Civic', value: null, sourceKey: 'civic' }
		]);
	});

	test('two cars with the same name get their own rows, and selecting one drills into that car', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve({
				...response(request),
				series: [
					{ key: 'mine', label: '2020 Toyota Corolla', values: [0.2] },
					{ key: 'shared', label: '2020 Toyota Corolla', values: [0.1] }
				]
			})
		);
		const { changes } = mount({ ...DEFAULT_EXPLORE, per: 'none', split: 'vehicle' });
		const ranking = await drawn('bar');
		const rows = ranking['data'] as Array<Record<string, unknown>>;
		expect(rows.map(r => r['label'])).toEqual([
			'2020 Toyota Corolla (1)',
			'2020 Toyota Corolla (2)'
		]);

		(ranking.onSelect as (row: Record<string, unknown>) => void)(rows[1]!);
		await settle();
		expect(changes.at(-1)).toMatchObject({ sel: 'total', seg: 'shared' });
	});

	test('with a series hidden, a selected month is compared with the average of what is shown', async () => {
		mount({ ...DEFAULT_EXPLORE, hide: ['fuel'], sel: '2025-01' });
		const panel = await screen.findByRole('dialog');

		expect(panel.textContent).toContain('33% above your average per month');
	});

	test('selecting a row of the ranking drills into that series over the whole range', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, per: 'none' });
		await settle();
		const ranking = await drawn('bar');
		const rows = ranking['data'] as Array<Record<string, unknown>>;
		(ranking.onSelect as (row: Record<string, unknown>) => void)(
			rows.find(r => r['label'] === 'Maintenance')!
		);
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

describe('Explore: drilling from lines and car panels, and the car shortcuts', () => {
	const FEB = new Date(2025, 1, 1);

	test('selecting a point on a line chart drills into that month and series', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, metric: 'costPerDistance', split: 'category' });
		const chart = await drawn('line');
		const maintenance = chart.series!.find(s => s.sourceKey === 'maintenance')!;
		chart.onSelect!({ date: FEB }, maintenance.key);
		await settle();

		expect(changes.at(-1)).toMatchObject({ sel: '2025-02', seg: 'maintenance' });
		expect(await screen.findByRole('dialog')).toBeInTheDocument();
	});

	test('selecting a bar in one car’s panel drills into that car', async () => {
		const { changes } = mount({ ...DEFAULT_EXPLORE, split: 'vehicle' });
		await waitFor(() => expect(live('bar').filter(p => p.series?.length === 1)).toHaveLength(2));
		const rav4 = live('bar').find(p => p.title === 'RAV4')!;
		rav4.onSelect!({ label: (rav4['data'] as Array<{ label: string }>)[1]!.label }, null);
		await settle();

		expect(changes.at(-1)).toMatchObject({ sel: '2025-02', seg: 'rav4' });
	});

	test('selecting a point in one car’s line panel drills into that car', async () => {
		const { changes } = mount({
			...DEFAULT_EXPLORE,
			metric: 'costPerDistance',
			split: 'vehicle',
			compare: 'cars'
		});
		await waitFor(() => expect(live('line').filter(p => p.title === 'Civic')).toHaveLength(1));
		const civic = live('line').find(p => p.title === 'Civic')!;
		civic.onSelect!({ date: FEB }, null);
		await settle();

		expect(changes.at(-1)).toMatchObject({ sel: '2025-02', seg: 'civic' });
	});

	test('a drilled-into car offers Show only that car, which filters to it', async () => {
		const onOnlyCar = vi.fn();
		mount({ ...DEFAULT_EXPLORE, split: 'vehicle', sel: '2025-01', seg: 'rav4' }, { onOnlyCar });
		const panel = await screen.findByRole('dialog');

		await fireEvent.click(within(panel).getByRole('button', { name: 'Show only RAV4' }));
		expect(onOnlyCar).toHaveBeenCalledWith('rav4');
	});

	test('with only that car already selected, Show only is not offered again', async () => {
		mount(
			{ ...DEFAULT_EXPLORE, split: 'vehicle', sel: '2025-01', seg: 'rav4' },
			{ onOnlyCar: vi.fn(), vehicleIds: ['rav4'] }
		);
		const panel = await screen.findByRole('dialog');
		expect(within(panel).queryByRole('button', { name: /^Show only/ })).toBeNull();
	});

	test('All cars in the month widens a car panel’s drill back to every car and focuses the split', async () => {
		const view = mount(
			{ ...DEFAULT_EXPLORE, split: 'vehicle', sel: '2025-01', seg: 'rav4' },
			{},
			{ deferred: true }
		);
		const panel = await screen.findByRole('dialog');
		await waitFor(() => expect(live('bar').find(p => p.title === 'RAV4')).toBeDefined());
		const rav4 = live('bar').find(p => p.title === 'RAV4')!;
		const label = (rav4['data'] as Array<{ label: string }>)[0]!.label;
		within(panel).getByRole('button', { name: 'Close' }).focus();

		await fireEvent.click(within(panel).getByRole('button', { name: `All cars in ${label}` }));
		await settle();

		expect(view.changes.at(-1)).toMatchObject({ sel: '2025-01', seg: undefined });
		const parts = within(await screen.findByRole('dialog')).getByRole('list', {
			name: 'Split of this period'
		});
		await waitFor(() =>
			expect(document.activeElement).toBe(within(parts).getAllByRole('button')[0])
		);
	});

	test('after All cars has moved focus to the split, a later update of the split leaves focus where the user put it', async () => {
		const view = mount(
			{ ...DEFAULT_EXPLORE, split: 'vehicle', sel: '2025-01', seg: 'rav4' },
			{},
			{ deferred: true }
		);
		const panel = await screen.findByRole('dialog');
		await waitFor(() => expect(live('bar').find(p => p.title === 'RAV4')).toBeDefined());
		const rav4 = live('bar').find(p => p.title === 'RAV4')!;
		const label = (rav4['data'] as Array<{ label: string }>)[0]!.label;
		await fireEvent.click(within(panel).getByRole('button', { name: `All cars in ${label}` }));
		await settle();
		const parts = within(await screen.findByRole('dialog')).getByRole('list', {
			name: 'Split of this period'
		});
		await waitFor(() =>
			expect(document.activeElement).toBe(within(parts).getAllByRole('button')[0])
		);

		const close = within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' });
		close.focus();
		await view.set({ query: { ...view.changes.at(-1)!, hide: ['civic'] } });
		await view.set({ query: view.changes.at(-1)! });

		expect(document.activeElement).toBe(close);
	});

	test('in a split by car, each part of the month offers Show only that car', async () => {
		const onOnlyCar = vi.fn();
		mount({ ...DEFAULT_EXPLORE, split: 'vehicle', sel: '2025-01' }, { onOnlyCar });
		const panel = await screen.findByRole('dialog');
		const parts = within(panel).getByRole('list', { name: 'Split of this period' });

		const buttons = within(parts).getAllByRole('button', { name: 'Show only' });
		expect(buttons).toHaveLength(2);
		await fireEvent.click(buttons[0]!);
		expect(onOnlyCar).toHaveBeenCalledWith('rav4');
	});

	test('the All cars crumb in the drill path widens a one-car view back to every car', async () => {
		const onAllCars = vi.fn();
		mount(DEFAULT_EXPLORE, { carsText: 'RAV4', onAllCars });
		await drawn('bar');
		const path = screen.getByRole('navigation', { name: 'Drill path' });

		await fireEvent.click(within(path).getByRole('button', { name: 'All cars' }));
		expect(onAllCars).toHaveBeenCalledTimes(1);
	});

	test('while the drill panel is open, the drill path behind it offers no buttons, and Close returns to the range', async () => {
		const { changes } = mount(
			{ ...DEFAULT_EXPLORE, sel: '2025-01', seg: 'fuel' },
			{ carsText: 'RAV4', onAllCars: vi.fn() }
		);
		const panel = await screen.findByRole('dialog');
		await drawn('bar');
		const path = screen.getByRole('navigation', { name: 'Drill path', hidden: true });

		expect(within(path).queryAllByRole('button', { hidden: true })).toHaveLength(0);
		expect(within(path).getByText('Last 12 months')).toBeTruthy();
		expect(within(path).getByText('All cars')).toBeTruthy();

		await fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
		expect(changes.at(-1)).toMatchObject({ sel: undefined, seg: undefined });
		await waitFor(() =>
			expect(
				within(screen.getByRole('navigation', { name: 'Drill path' })).getByRole('button', {
					name: 'All cars'
				})
			).toBeTruthy()
		);
	});

	test('an empty filtered view names the filter and offers Clear filters', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve(response(request, [0, 0]))
		);
		const onClearFilters = vi.fn();
		mount(
			{ ...DEFAULT_EXPLORE, metric: 'count', split: 'none' },
			{ filterLabel: 'last 3 months, RAV4', onClearFilters }
		);
		await screen.findByText('Not enough data yet');

		expect(screen.getByText(/, last 3 months, RAV4\./)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
		expect(onClearFilters).toHaveBeenCalledTimes(1);
	});

	test('an unfiltered empty view offers only Reset chart', async () => {
		mocks.query.mockImplementation((request: Request) =>
			Promise.resolve(response(request, [0, 0]))
		);
		mount({ ...DEFAULT_EXPLORE, metric: 'count', split: 'none' });
		await screen.findByText('Not enough data yet');
		expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
		expect(screen.getByRole('button', { name: /Reset chart/ })).toBeInTheDocument();
	});
});
