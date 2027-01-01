import { beforeEach, describe, expect, test, vi } from 'vitest';
import { tick } from 'svelte';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
let heroProps: Record<string, unknown> = {};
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
		getVehicleStats: () => Promise.resolve([]),
		getExpenseSummary: (...args: unknown[]) => getExpenseSummary(...args),
		getExpenseCount: () => Promise.resolve(1),
		getAllExpenses: () =>
			Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 5, offset: 0 } })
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

const OWNED: Vehicle = {
	id: 'v1',
	userId: 'u1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'car',
	ownerCurrency: 'USD',
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const SHARED: Vehicle = {
	...OWNED,
	id: 'v2',
	userId: 'owner-sam',
	make: 'Ford',
	model: 'Transit',
	year: 2021,
	sharedAccess: { level: 'viewer', sharedBy: 'Sam', shareId: 'share-v2' }
} as unknown as Vehicle;

function fuel(vehicleId: string, amount: number): ExpenseSummary {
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
		currency: 'USD'
	};
}

const OWNED_SPEND: Record<TimePeriod, number> = { '7d': 20, '30d': 100, '90d': 0, '1y': 0, all: 0 };

type Reply = (summary: ExpenseSummary | Error) => void;

function summaries() {
	const waiting = new Map<string, Reply>();
	const held = new Set<string>();
	getExpenseSummary.mockImplementation(
		({ vehicleId, period }: { vehicleId?: string; period: TimePeriod }) => {
			const key = `${vehicleId ?? 'owned'}:${period}`;
			if (!held.has(key)) {
				return vehicleId
					? Promise.resolve(fuel(vehicleId, 40))
					: Promise.resolve(fuel(OWNED.id, OWNED_SPEND[period]));
			}
			return new Promise<ExpenseSummary>((resolve, reject) =>
				waiting.set(key, reply => (reply instanceof Error ? reject(reply) : resolve(reply)))
			);
		}
	);
	return {
		hold: (key: string) => held.add(key),
		release: (key: string) => held.delete(key),
		reply: async (key: string, summary: ExpenseSummary | Error) => {
			await waitFor(() => expect(waiting.has(key)).toBe(true));
			waiting.get(key)!(summary);
		}
	};
}

const rowOf = (name: string) =>
	within(screen.getByTestId('vehicle-rows'))
		.queryAllByRole('listitem')
		.find(item => item.textContent?.includes(name))!;

const camry = () => rowOf('2020 Toyota Camry');
const transit = () => rowOf('2021 Ford Transit');
const transitPending = () => within(transit()).queryByTestId('vehicle-spend-pending');

function changePeriod(period: TimePeriod) {
	(heroProps['onPeriodChange'] as (p: TimePeriod) => void)(period);
}

async function settledOn(total: number) {
	await waitFor(() => expect(heroProps['total']).toBe(total));
	await waitFor(() => expect(heroProps['totalPending']).toBe(false));
	expect(heroProps['isUpdating']).toBe(false);
	expect(transitPending()).toBeNull();
}

beforeEach(() => {
	vi.clearAllMocks();
	heroProps = {};
	sharedProps = {};
	getVehicles.mockImplementation(() => Promise.resolve([OWNED, SHARED]));
});

describe('switching period with a shared car', () => {
	test('while the new period’s shared summary is held, its row and the total wait instead of showing the old period', async () => {
		const api = summaries();
		render(Page);
		await settledOn(140);
		api.hold('v2:7d');

		changePeriod('7d');

		await waitFor(() => expect(transitPending()).not.toBeNull());
		expect(heroProps['totalPending']).toBe(true);
		expect(transit()).not.toHaveTextContent('$40.00');

		await waitFor(() => expect(camry()).toHaveTextContent('$20.00'));
		expect(heroProps['period']).toBe('7d');
		expect(heroProps['totalPending']).toBe(true);
		expect(transitPending()).not.toBeNull();
		expect(transit()).not.toHaveTextContent('$40.00');

		await api.reply('v2:7d', fuel(SHARED.id, 5));

		await settledOn(25);
		expect(transit()).toHaveTextContent('$5.00');
		expect(getExpenseSummary.mock.calls.map(call => call[0])).toEqual([
			{ period: '30d' },
			{ vehicleId: SHARED.id, period: '30d' },
			{ period: '7d' },
			{ vehicleId: SHARED.id, period: '7d' }
		]);
	});

	test('with both new-period summaries held, the shared row and the total wait from the moment the period changes', async () => {
		const api = summaries();
		render(Page);
		await settledOn(140);
		expect(transit()).toHaveTextContent('$40.00');
		api.hold('owned:7d');
		api.hold('v2:7d');

		changePeriod('7d');
		await tick();

		expect(heroProps['period']).toBe('7d');
		expect(transitPending()).not.toBeNull();
		expect(transit()).not.toHaveTextContent('$40.00');
		expect(heroProps['totalPending']).toBe(true);
		expect(camry()).toHaveTextContent('$100.00');

		await api.reply('owned:7d', fuel(OWNED.id, 20));
		await waitFor(() => expect(camry()).toHaveTextContent('$20.00'));
		expect(transitPending()).not.toBeNull();
		expect(transit()).not.toHaveTextContent('$40.00');
		expect(heroProps['totalPending']).toBe(true);

		await api.reply('v2:7d', fuel(SHARED.id, 5));
		await settledOn(25);
		expect(transit()).toHaveTextContent('$5.00');
	});

	test.each([
		['before', ['v2:30d', 'owned:7d']],
		['after', ['owned:7d', 'v2:30d']]
	])(
		'an old-period shared answer that lands %s the new owned summary never shows under the new period',
		async (_when, order) => {
			const api = summaries();
			api.hold('v2:30d');
			api.hold('owned:7d');
			api.hold('v2:7d');
			render(Page);
			await waitFor(() => expect(camry()).toHaveTextContent('$100.00'));
			expect(transitPending()).not.toBeNull();

			changePeriod('7d');
			await tick();
			expect(heroProps['period']).toBe('7d');

			for (const key of order) {
				await api.reply(
					key,
					key === 'v2:30d' ? fuel(SHARED.id, 40) : fuel(OWNED.id, OWNED_SPEND['7d'])
				);
				await tick();
				expect(transitPending()).not.toBeNull();
				expect(transit()).not.toHaveTextContent('$40.00');
				expect(heroProps['totalPending']).toBe(true);
			}
			await waitFor(() => expect(camry()).toHaveTextContent('$20.00'));
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(transitPending()).not.toBeNull();
			expect(transit()).not.toHaveTextContent('$40.00');
			expect(heroProps['totalPending']).toBe(true);

			await api.reply('v2:7d', fuel(SHARED.id, 5));
			await settledOn(25);
			expect(heroProps['period']).toBe('7d');
			expect(transit()).toHaveTextContent('$5.00');
			expect(transit()).not.toHaveTextContent('$40.00');
		}
	);

	test('a choice from a picker opened before a refresh’s shared fill settles once both summaries arrive', async () => {
		getVehicles.mockImplementation(() => Promise.resolve([OWNED]));
		const api = summaries();
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(100));

		let releaseList: (list: Vehicle[]) => void = () => {};
		getVehicles.mockImplementation(
			() => new Promise<Vehicle[]>(resolve => (releaseList = resolve))
		);
		api.hold('v2:30d');
		api.hold('v2:7d');
		(sharedProps['onAccepted'] as () => void)();
		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		releaseList([OWNED, SHARED]);
		await waitFor(() => expect(transitPending()).not.toBeNull());

		changePeriod('7d');
		await api.reply('v2:30d', fuel(SHARED.id, 40));
		await api.reply('v2:7d', fuel(SHARED.id, 5));

		await settledOn(25);
		expect(heroProps['period']).toBe('7d');
		expect(transit()).toHaveTextContent('$5.00');
	});

	test('a switch that fails while the opening shared fill is held returns to that period and still fills it in', async () => {
		const api = summaries();
		api.hold('v2:30d');
		api.hold('owned:7d');
		render(Page);
		await waitFor(() => expect(camry()).toHaveTextContent('$100.00'));

		changePeriod('7d');
		await api.reply('owned:7d', new Error('offline'));
		await waitFor(() => expect(heroProps['period']).toBe('30d'));
		expect(heroProps['totalPending']).toBe(true);

		await api.reply('v2:30d', fuel(SHARED.id, 40));

		await settledOn(140);
		expect(transit()).toHaveTextContent('$40.00');
	});
});
