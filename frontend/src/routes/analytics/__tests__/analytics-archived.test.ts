import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const mocks = vi.hoisted(() => ({
	url: new URL('https://vroom.test/analytics'),
	goto: vi.fn(),
	getSummary: vi.fn(),
	vehicles: [] as Array<Record<string, unknown>>,
	vehiclesError: false
}));

const CIVIC = { id: 'civic', year: 2019, make: 'Honda', model: 'Civic' };
const SOLD = {
	id: 'sold',
	year: 2012,
	make: 'Ford',
	model: 'Focus',
	archivedAt: '2026-09-02T12:00:00.000Z'
};

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return mocks.url;
		}
	}
}));
vi.mock('#lib/components/analytics/fuel/FuelStatsTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExploreStub.svelte')).default
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () =>
			mocks.vehiclesError
				? Promise.reject(new Error('Network down'))
				: Promise.resolve(mocks.vehicles)
	}
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => new Promise(() => {}), getSummary: mocks.getSummary },
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

import Page from '../+page.svelte';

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

const lastSummaryCars = () => mocks.getSummary.mock.calls.at(-1)?.[0].vehicleIds;

beforeEach(() => {
	mocks.goto.mockReset();
	mocks.getSummary.mockReset();
	mocks.getSummary.mockResolvedValue(SUMMARY);
	mocks.vehicles = [CIVIC, SOLD];
	mocks.vehiclesError = false;
});

describe('archived cars in analytics', () => {
	test('with the switch off, a picked archived car is dropped and the URL is cleaned', async () => {
		mocks.url = new URL('https://vroom.test/analytics?cars=sold');
		render(Page);

		await waitFor(() => expect(mocks.goto).toHaveBeenCalled());
		expect(String(mocks.goto.mock.calls.at(-1)?.[0])).not.toContain('cars=');
		expect(lastSummaryCars()).toBeUndefined();
	});

	test('with the switch on and no car picked, every car is asked for by id', async () => {
		mocks.url = new URL('https://vroom.test/analytics?archived=1');
		render(Page);

		await waitFor(() => expect(lastSummaryCars()).toEqual(['civic', 'sold']));
		expect(await screen.findByRole('button', { name: /Cars\s*All, with archived/ })).toBeTruthy();
		await waitFor(() => expect(screen.getByTestId('explore-scope').textContent).toBe('All cars|2'));
	});

	test('with the switch on, an archived car can be picked on its own', async () => {
		mocks.url = new URL('https://vroom.test/analytics?archived=1&cars=sold');
		render(Page);

		await waitFor(() => expect(lastSummaryCars()).toEqual(['sold']));
		expect(mocks.goto).not.toHaveBeenCalled();
	});

	test('when every car is archived, the empty state offers to include them', async () => {
		mocks.vehicles = [SOLD];
		mocks.url = new URL('https://vroom.test/analytics');
		mocks.getSummary.mockResolvedValue({
			...SUMMARY,
			quickStats: { ...SUMMARY.quickStats, vehicleCount: 0 }
		});
		render(Page);

		expect(
			await screen.findByRole('heading', { name: 'Every car is archived' }, { timeout: 15_000 })
		).toBeTruthy();
		expect(screen.queryByRole('heading', { name: 'Add a vehicle first' })).toBeNull();
		(
			await screen.findByRole('button', { name: 'Include archived cars' }, { timeout: 15_000 })
		).click();
		await waitFor(() => expect(String(mocks.goto.mock.calls.at(-1)?.[0])).toContain('archived=1'));
	});

	test('when the car list fails to load, it offers Retry instead of guessing', async () => {
		mocks.vehiclesError = true;
		mocks.url = new URL('https://vroom.test/analytics');
		mocks.getSummary.mockResolvedValue({
			...SUMMARY,
			quickStats: { ...SUMMARY.quickStats, vehicleCount: 0 }
		});
		render(Page);

		expect(await screen.findByText("Couldn't load your cars")).toBeTruthy();
		expect(screen.getByRole('button', { name: /Retry/ })).toBeTruthy();
		expect(screen.queryByRole('heading', { name: 'Add a vehicle first' })).toBeNull();
	});

	test('with no cars at all, the add-a-vehicle empty state stays', async () => {
		mocks.vehicles = [];
		mocks.url = new URL('https://vroom.test/analytics');
		mocks.getSummary.mockResolvedValue({
			...SUMMARY,
			quickStats: { ...SUMMARY.quickStats, vehicleCount: 0 }
		});
		render(Page);

		expect(
			await screen.findByRole('heading', { name: 'Add a vehicle first' }, { timeout: 15_000 })
		).toBeTruthy();
	});
});
