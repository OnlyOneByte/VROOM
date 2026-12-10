import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { page } from './page-state.svelte.ts';

const mocks = vi.hoisted(() => ({
	goto: vi.fn(),
	query: vi.fn(),
	queryItems: vi.fn(),
	getSummary: vi.fn()
}));

vi.mock('$app/state', () => ({ page }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/components/analytics/explore/explore-bar-chart.ts', async () => ({
	PlainBarChart: (
		await import('#lib/components/analytics/explore/__tests__/stubs/BarChartStub.svelte')
	).default
}));
vi.mock('#lib/components/analytics/explore/explore-ranking-chart.ts', async () => ({
	AppBarChart: (
		await import('#lib/components/analytics/explore/__tests__/stubs/BarChartStub.svelte')
	).default
}));
vi.mock('#lib/components/analytics/explore/explore-line-chart.ts', async () => ({
	AppLineChart: (
		await import('#lib/components/analytics/explore/__tests__/stubs/LineChartStub.svelte')
	).default
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => Promise.resolve([{ id: 'civic', year: 2019, make: 'Honda', model: 'Civic' }])
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(3) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: (...args: unknown[]) => mocks.query(...args),
		queryItems: (...args: unknown[]) => mocks.queryItems(...args),
		insights: () => new Promise(() => {}),
		getSummary: mocks.getSummary
	},
	getDefaultDateRange: () => ({ startDate: 1735689600, endDate: 1767225600, ytdStart: 1735689600 })
}));

const { default: Page } = await import('../+page.svelte');
const { queryCache } = await import('#lib/components/analytics/explore/query-state.ts');
const { live } =
	await import('#lib/components/analytics/explore/__tests__/stubs/chart-registry.ts');

interface Request {
	metric: string;
	interval: string;
	groupBy: string;
	start: number;
	end: number;
}

function answer(request: Request) {
	const keys = request.groupBy === 'category' ? ['fuel', 'maintenance'] : ['civic'];
	return Promise.resolve({
		metric: request.metric,
		unit: 'USD',
		interval: request.interval,
		groupBy: request.groupBy,
		range: { start: request.start, end: request.end },
		buckets: request.interval === 'none' ? ['total'] : ['2025-01', '2025-02'],
		series: keys.map((key, i) => ({ key, label: key, values: [100 + i, 50 + i] })),
		totals: { value: 300, perBucket: 150, perDistance: 0.5, distance: 600 },
		compare: null
	});
}

const SUMMARY = {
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
};

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
};
const lastRequest = () => mocks.query.mock.calls.at(-1)?.[0] as Request;
const navigatedTo = () => new URL(String(mocks.goto.mock.calls.at(-1)?.[0]), 'https://vroom.test');

function open(path: string) {
	page.url = new URL(path, 'https://vroom.test');
	render(Page);
}

beforeAll(async () => {
	await import('#lib/components/analytics/explore/ExploreTab.svelte');
}, 60_000);

beforeEach(() => {
	queryCache.clear();
	mocks.goto.mockReset();
	mocks.goto.mockImplementation((href: string) => {
		page.url = new URL(href, 'https://vroom.test');
		flushSync();
		return Promise.resolve();
	});
	mocks.query.mockReset();
	mocks.query.mockImplementation(answer);
	mocks.queryItems.mockReset();
	mocks.queryItems.mockResolvedValue({
		count: 1,
		total: 100,
		categories: ['fuel'],
		items: [
			{
				id: 'e1',
				description: 'Costco',
				category: 'fuel',
				vehicleName: 'Civic',
				date: 1736000000,
				amount: 100
			}
		],
		fuel: null,
		others: null
	});
	mocks.getSummary.mockReset();
	mocks.getSummary.mockResolvedValue(SUMMARY);
});

describe('Explore state lives in the URL', () => {
	test('a shared link opens on its metric, interval and split', async () => {
		open('/analytics?metric=distance&per=quarter&split=vehicle');
		await waitFor(() => expect(mocks.query).toHaveBeenCalled());
		await settle();

		expect(lastRequest()).toMatchObject({
			metric: 'distance',
			interval: 'quarter',
			groupBy: 'vehicle'
		});
		const options = await screen.findByRole('group', { name: 'Chart options' });
		expect(
			within(options).getByRole('button', { name: /^Metric Distance driven/ })
		).toBeInTheDocument();
		expect(within(options).getByRole('button', { name: /^By Quarter/ })).toBeInTheDocument();
		expect(within(options).getByRole('button', { name: /^Split by Car/ })).toBeInTheDocument();
	});

	test('changing the metric writes it to the URL, keeps the date range, and asks for it', async () => {
		open('/analytics?range=3m');
		await waitFor(() => expect(mocks.query).toHaveBeenCalled());
		const start = lastRequest().start;

		const chip = await screen.findByRole('button', { name: /^Metric/ });
		chip.focus();
		await fireEvent.click(chip);
		await settle();
		const menu = document.getElementById(chip.getAttribute('aria-controls') ?? '')!;
		await fireEvent.click(within(menu).getByRole('button', { name: 'Number of expenses' }));
		await settle();

		expect(navigatedTo().searchParams.get('metric')).toBe('count');
		expect(navigatedTo().searchParams.get('range')).toBe('3m');
		expect(lastRequest()).toMatchObject({ metric: 'count', start });
	});

	test('a new date range in the URL asks Explore for that range', async () => {
		open('/analytics');
		await waitFor(() => expect(live('bar').length).toBeGreaterThan(0));
		const before = lastRequest();

		page.url = new URL('https://vroom.test/analytics?range=3m');
		flushSync();

		await waitFor(() => expect(lastRequest().start).toBeGreaterThan(before.start));
		expect(lastRequest()).toMatchObject({ metric: before.metric, groupBy: before.groupBy });
		await waitFor(() =>
			expect(screen.getByRole('navigation', { name: 'Drill path' }).textContent).toMatch(
				/3 months/i
			)
		);
	});

	test('a drilled-in link opens its drill panel, and closing it takes sel and seg out of the URL', async () => {
		open('/analytics?sel=2025-01&seg=fuel&range=3m');
		const panel = await screen.findByRole('dialog');
		await settle();
		expect(mocks.queryItems).toHaveBeenCalledWith(expect.objectContaining({ keys: ['fuel'] }));
		expect(within(panel).getByText('Costco')).toBeInTheDocument();

		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await settle();

		const url = navigatedTo();
		expect(url.searchParams.has('sel')).toBe(false);
		expect(url.searchParams.has('seg')).toBe(false);
		expect(url.searchParams.get('range')).toBe('3m');
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	});

	test('selecting a bar writes the bucket and segment into the URL', async () => {
		open('/analytics');
		await waitFor(() => expect(live('bar').length).toBeGreaterThan(0));
		const chart = live('bar').at(-1)!;
		const fuel = chart.series!.find(s => s.sourceKey === 'fuel')!;
		chart.onSelect!({ label: (chart['data'] as Array<{ label: string }>)[0]!.label }, fuel.key);
		await settle();

		expect(navigatedTo().searchParams.get('sel')).toBe('2025-01');
		expect(navigatedTo().searchParams.get('seg')).toBe('fuel');
		expect(await screen.findByRole('dialog')).toBeInTheDocument();
	});
});
