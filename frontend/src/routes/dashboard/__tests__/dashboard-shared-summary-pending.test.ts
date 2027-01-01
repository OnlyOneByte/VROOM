import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({ default: () => {} }));

const getVehicles = vi.fn();
const getVehicleStats = vi.fn();
const getExpenseSummary = vi.fn();
const getExpenseCount = vi.fn(() => Promise.resolve(1));
const getAllExpenses = vi.fn();
const listReminders = vi.fn();
const getRecurringCost = vi.fn();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: (...args: unknown[]) => getVehicles(...args),
		getPhotoThumbnailUrl: () => ''
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getVehicleStats: (...args: unknown[]) => getVehicleStats(...args),
		getExpenseSummary: (...args: unknown[]) => getExpenseSummary(...args),
		getExpenseCount: () => getExpenseCount(),
		getAllExpenses: (...args: unknown[]) => getAllExpenses(...args)
	}
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: (...args: unknown[]) => listReminders(...args),
		getRecurringCost: (...args: unknown[]) => getRecurringCost(...args)
	}
}));

const getAllPolicies = vi.fn(() => Promise.resolve([]));
const analyticsQuery = vi.fn(() => Promise.resolve(null));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getAllPolicies: () => getAllPolicies() }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: (...args: unknown[]) => analyticsQuery(...(args as [])) }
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

function fuel(vehicleId: string, amount: number, currency?: string): ExpenseSummary {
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
		...(currency ? { currency } : {})
	};
}

interface Held {
	resolve: (summary: ExpenseSummary) => void;
	reject: (error: Error) => void;
}

function holdSharedSummary(ownedAmount = 100): Held {
	const held: Held = { resolve: () => {}, reject: () => {} };
	getExpenseSummary.mockImplementation(({ vehicleId }: { vehicleId?: string }) => {
		if (vehicleId !== SHARED.id) return Promise.resolve(fuel(OWNED.id, ownedAmount, 'USD'));
		return new Promise<ExpenseSummary>((resolve, reject) => {
			held.resolve = resolve;
			held.reject = reject;
		});
	});
	return held;
}

const rowOf = (name: string) =>
	within(screen.getByTestId('vehicle-rows'))
		.queryAllByRole('listitem')
		.find(item => item.textContent?.includes(name))!;

const hero = () => screen.getByTestId('dashboard-hero');

async function ownedDataShown() {
	await waitFor(() => expect(rowOf('2020 Toyota Camry')).toHaveTextContent('$100.00'));
}

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockImplementation(() => Promise.resolve([OWNED, SHARED]));
	getVehicleStats.mockImplementation(() => Promise.resolve([]));
	getAllExpenses.mockImplementation(() =>
		Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 5, offset: 0 } })
	);
	listReminders.mockImplementation(() => Promise.resolve([]));
	getRecurringCost.mockImplementation(() => Promise.resolve({ count: 0, monthlyTotal: 0 }));
});

describe('dashboard with a shared car summary still on its way', () => {
	test('the page is not busy once the owned data resolves, and the shared row shows its own loading state', async () => {
		holdSharedSummary();
		const { container } = render(Page);

		await ownedDataShown();
		await waitFor(() =>
			expect(getExpenseSummary).toHaveBeenCalledWith({ vehicleId: SHARED.id, period: '30d' })
		);

		expect(container.querySelector('[aria-busy="true"]')).toBeNull();
		const sharedRow = rowOf('2021 Ford Transit');
		expect(within(sharedRow).getByTestId('vehicle-spend-pending')).toBeInTheDocument();
		expect(sharedRow).toHaveTextContent('Loading spending');
		expect(sharedRow).not.toHaveTextContent('$0.00');
		expect(within(rowOf('2020 Toyota Camry')).queryByTestId('vehicle-spend-pending')).toBeNull();
	});

	test('the hero never shows the owned-only total as complete while a shared summary is pending', async () => {
		holdSharedSummary();
		render(Page);

		await ownedDataShown();

		expect(hero()).not.toHaveAttribute('aria-busy', 'true');
		expect(hero()).not.toHaveTextContent('$100.00');
		expect(hero()).toHaveTextContent('Loading spending');
		expect(within(hero()).getByRole('combobox', { name: /^Period:/ })).toBeDisabled();
	});

	test('when the shared summary arrives, its row and the total fill in', async () => {
		const held = holdSharedSummary();
		render(Page);
		await ownedDataShown();

		held.resolve(fuel(SHARED.id, 40, 'USD'));

		await waitFor(() => expect(rowOf('2021 Ford Transit')).toHaveTextContent('$40.00'));
		expect(within(rowOf('2021 Ford Transit')).queryByTestId('vehicle-spend-pending')).toBeNull();
		expect(within(hero()).getByText('$140.00')).toBeInTheDocument();
		expect(hero()).not.toHaveTextContent('Loading spending');
		expect(within(hero()).getByRole('combobox', { name: /^Period:/ })).toBeEnabled();
	});

	test('a shared summary in another currency arrives kept apart, never added into the total', async () => {
		const held = holdSharedSummary();
		render(Page);
		await ownedDataShown();

		held.resolve(fuel(SHARED.id, 90, 'EUR'));

		await waitFor(() => expect(rowOf('2021 Ford Transit')).toHaveTextContent('€90.00'));
		expect(within(hero()).getByText('$100.00')).toBeInTheDocument();
		expect(hero()).not.toHaveTextContent('$190.00');
		expect(screen.getByTestId('dashboard-kept-apart')).toHaveTextContent('€90.00');
	});

	test('a failed shared summary leaves that row as dev shows it and the rest of the page usable', async () => {
		const held = holdSharedSummary();
		const { container } = render(Page);
		await ownedDataShown();

		held.reject(new Error('offline'));

		await waitFor(() =>
			expect(within(rowOf('2021 Ford Transit')).queryByTestId('vehicle-spend-pending')).toBeNull()
		);
		expect(rowOf('2021 Ford Transit')).toHaveTextContent('$0.00');
		expect(within(hero()).getByText('$100.00')).toBeInTheDocument();
		expect(within(hero()).getByRole('combobox', { name: /^Period:/ })).toBeEnabled();
		expect(container.querySelector('[aria-busy="true"]')).toBeNull();
	});

	test('with two shared cars, each row fills in as its own summary arrives and the total waits for both', async () => {
		const second = {
			...SHARED,
			id: 'v3',
			make: 'Mazda',
			model: 'Roadster',
			sharedAccess: { level: 'viewer', sharedBy: 'Kenji', shareId: 'share-v3' }
		} as unknown as Vehicle;
		getVehicles.mockImplementation(() => Promise.resolve([OWNED, SHARED, second]));
		const waiting = new Map<string, (summary: ExpenseSummary) => void>();
		getExpenseSummary.mockImplementation(({ vehicleId }: { vehicleId?: string }) => {
			if (!vehicleId) return Promise.resolve(fuel(OWNED.id, 100, 'USD'));
			return new Promise<ExpenseSummary>(resolve => waiting.set(vehicleId, resolve));
		});
		render(Page);
		await ownedDataShown();
		await waitFor(() => expect(waiting.size).toBe(2));

		waiting.get(second.id)!(fuel(second.id, 25, 'USD'));

		await waitFor(() => expect(rowOf('2021 Mazda Roadster')).toHaveTextContent('$25.00'));
		expect(
			within(rowOf('2021 Ford Transit')).getByTestId('vehicle-spend-pending')
		).toBeInTheDocument();
		expect(hero()).not.toHaveTextContent('$125.00');
		expect(hero()).toHaveTextContent('Loading spending');

		waiting.get(SHARED.id)!(fuel(SHARED.id, 40, 'USD'));

		await waitFor(() => expect(within(hero()).getByText('$165.00')).toBeInTheDocument());
		expect(rowOf('2021 Ford Transit')).toHaveTextContent('$40.00');
	});

	test('the shared car still costs exactly one summary request', async () => {
		const held = holdSharedSummary();
		render(Page);
		await ownedDataShown();
		held.resolve(fuel(SHARED.id, 40, 'USD'));
		await waitFor(() => expect(rowOf('2021 Ford Transit')).toHaveTextContent('$40.00'));

		expect(getExpenseSummary.mock.calls.map(call => call[0])).toEqual([
			{ period: '30d' },
			{ vehicleId: SHARED.id, period: '30d' }
		]);
	});

	test('the split keeps its space when the shared summary settles with nothing spent in the period', async () => {
		const held = holdSharedSummary(0);
		render(Page);
		await waitFor(() => expect(rowOf('2020 Toyota Camry')).toHaveTextContent('$0.00'));
		await waitFor(() =>
			expect(getExpenseSummary).toHaveBeenCalledWith({ vehicleId: SHARED.id, period: '30d' })
		);
		expect(within(hero()).getByTestId('dashboard-hero-skeleton')).toBeInTheDocument();

		held.resolve(fuel(SHARED.id, 0, 'USD'));

		await waitFor(() => expect(within(hero()).getByText('$0.00')).toBeInTheDocument());
		expect(within(hero()).queryByTestId('dashboard-hero-skeleton')).toBeNull();
		expect(within(hero()).getByTestId('dashboard-split-bar')).toBeInTheDocument();
	});

	test('the pending split holds the settled legend’s entries, and each amount slot reserves the same width pending and settled', async () => {
		const held = holdSharedSummary();
		render(Page);
		await ownedDataShown();
		const legendOf = () => within(hero()).getAllByRole('list', { hidden: true }).at(-1)!;
		const slots = () =>
			([...legendOf().children] as HTMLElement[]).map(entry => {
				const amount = entry.lastElementChild as HTMLElement;
				return {
					label: entry.firstElementChild?.textContent?.trim(),
					minWidth: amount.style.minWidth,
					classes: [...amount.classList]
				};
			});
		const reserved = `${'$999,999,999'.length}ch`;

		expect(within(hero()).getByTestId('dashboard-hero-skeleton')).toHaveAttribute(
			'aria-hidden',
			'true'
		);
		const pending = slots();
		expect(pending.map(slot => slot.label)).toEqual(['Ownership', 'Fuel & charging', 'Upkeep']);
		for (const slot of pending) {
			expect(slot.minWidth).toBe(reserved);
			expect(slot.classes).toEqual(
				expect.arrayContaining(['text-xl', 'font-semibold', 'tabular-nums'])
			);
		}
		const pendingClasses = legendOf().className;

		held.resolve(fuel(SHARED.id, 40, 'USD'));
		await waitFor(() => expect(within(hero()).queryByTestId('dashboard-hero-skeleton')).toBeNull());

		expect(legendOf().className).toBe(pendingClasses);
		expect(legendOf().classList).toContain('flex-wrap');
		expect(legendOf().classList).not.toContain('overflow-x-auto');
		const settled = slots();
		expect(settled.map(slot => slot.label)).toEqual(['Ownership', 'Fuel & charging', 'Upkeep']);
		for (const slot of settled) {
			expect(slot.minWidth).toBe(reserved);
			expect(slot.classes).toEqual(
				expect.arrayContaining(['text-xl', 'font-semibold', 'tabular-nums'])
			);
		}
	});

	test('without shared cars, the legend reserves no width', async () => {
		getVehicles.mockImplementation(() => Promise.resolve([OWNED]));
		holdSharedSummary();
		render(Page);

		await waitFor(() => expect(within(hero()).getByText('$100.00')).toBeInTheDocument());
		const legend = within(hero()).getAllByRole('list').at(-1)!;
		expect(legend.children).toHaveLength(3);
		for (const entry of legend.children) {
			expect((entry.lastElementChild as HTMLElement).style.minWidth).toBe('');
		}
	});

	test('without shared cars, a period with nothing spent still leaves the split out', async () => {
		getVehicles.mockImplementation(() => Promise.resolve([OWNED]));
		holdSharedSummary(0);
		render(Page);

		await waitFor(() => expect(within(hero()).getByText('$0.00')).toBeInTheDocument());
		expect(within(hero()).queryByTestId('dashboard-hero-skeleton')).toBeNull();
		expect(within(hero()).queryByTestId('dashboard-split-bar')).toBeNull();
	});
});
