import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExploreStub.svelte')).default
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () =>
			Promise.resolve({
				quickStats: {
					vehicleCount: 1,
					ytdSpending: 0,
					avgEfficiency: null,
					costPerDistance: null,
					fleetHealthScore: 0,
					units: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
				},
				fuelStats: null,
				fuelAdvanced: null
			})
	},
	getDefaultDateRange: () => ({})
}));

const OWN = { id: 'own', year: 2021, make: 'Toyota', model: 'Corolla' };
const SHARED = { id: 'shared', year: 2020, make: 'Ford', model: 'F-150', sharedAccess: {} };
const getVehicles = vi.hoisted(() => vi.fn());
const getExpenseCount = vi.hoisted(() => vi.fn());
const getExpenseSummary = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles } }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount, getExpenseSummary }
}));

const { default: Page } = await import('../+page.svelte');

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockResolvedValue([OWN]);
	getExpenseCount.mockResolvedValue(0);
});

async function bothLoadsSettled() {
	await waitFor(() => expect(getExpenseCount).toHaveBeenCalled());
	await waitFor(() => expect(getVehicles).toHaveBeenCalled());
	await Promise.allSettled([
		...getExpenseCount.mock.results.map(r => r.value),
		...getVehicles.mock.results.map(r => r.value)
	]);
	await tick();
}

describe('analytics with a car but nothing logged', () => {
	test('the Explore tab explains itself and offers the first expense instead of the measures', async () => {
		render(Page);

		expect(
			await screen.findByRole('heading', { name: 'Nothing to explore yet' }, { timeout: 15_000 })
		).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Add first expense' })).toHaveAttribute(
			'href',
			'/expenses/new'
		);
		expect(screen.getByRole('heading', { level: 1, name: 'Analytics' })).toBeInTheDocument();
		expect(getExpenseCount).toHaveBeenCalledTimes(1);
		expect(getExpenseSummary).not.toHaveBeenCalled();
	});

	test('Explore waits for the expense count, so it never flashes before the empty state', async () => {
		let answer: (value: number) => void = () => {};
		getExpenseCount.mockReturnValue(new Promise(resolve => (answer = resolve)));
		const { container } = render(Page);
		await waitFor(() => expect(getVehicles).toHaveBeenCalled());
		await Promise.allSettled(getVehicles.mock.results.map(r => r.value));
		await tick();

		expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Analytics filters"]')).toBeNull();
		expect(screen.queryByRole('heading', { name: 'Nothing to explore yet' })).toBeNull();

		answer(0);
		expect(
			await screen.findByRole('heading', { name: 'Nothing to explore yet' }, { timeout: 15_000 })
		).toBeInTheDocument();
	});

	test('the other tabs stay, since loans, insurance and trips need no expense', async () => {
		render(Page);
		await screen.findByRole('heading', { name: 'Nothing to explore yet' }, { timeout: 15_000 });

		await fireEvent.click(screen.getByRole('tab', { name: 'Year in review' }));
		expect(screen.getByRole('tab', { name: 'Year in review' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		expect(screen.queryByRole('heading', { name: 'Nothing to explore yet' })).toBeNull();
	});

	test('once anything is logged, Explore shows as usual', async () => {
		getExpenseCount.mockResolvedValue(1);
		render(Page);
		await bothLoadsSettled();

		expect(screen.getByRole('tablist')).toBeTruthy();
		expect(screen.queryByRole('heading', { name: 'Nothing to explore yet' })).toBeNull();
	});

	test('a car shared with me may have data of its own, so Explore shows as usual', async () => {
		getVehicles.mockResolvedValue([OWN, SHARED]);
		render(Page);
		await bothLoadsSettled();

		expect(screen.queryByRole('heading', { name: 'Nothing to explore yet' })).toBeNull();
	});

	test('if the count cannot load, the page makes no claim and Explore shows as usual', async () => {
		getExpenseCount.mockRejectedValue(new Error('offline'));
		render(Page);
		await bothLoadsSettled();

		expect(screen.queryByRole('heading', { name: 'Nothing to explore yet' })).toBeNull();
	});
});
