import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';

const vehicleCount = vi.hoisted(() => ({ value: 0 }));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));
vi.mock('#lib/components/analytics/fuel/FuelStatsTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExploreStub.svelte')).default
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () =>
			Promise.resolve({
				quickStats: {
					vehicleCount: vehicleCount.value,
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

import Page from '../+page.svelte';

describe('analytics with no vehicles', () => {
	test('shows the Add vehicle empty state instead of zero tiles and tabs', async () => {
		vehicleCount.value = 0;
		const { container } = render(Page);

		await screen.findByRole('heading', { name: 'Add a vehicle first' }, { timeout: 15_000 });
		expect(screen.getByRole('link', { name: 'Add vehicle' })).toHaveAttribute(
			'href',
			'/vehicles/new'
		);
		expect(screen.queryByRole('tablist')).toBeNull();
		expect(screen.getByRole('heading', { level: 1, name: 'Analytics' })).toBeInTheDocument();
		expect(screen.queryByText('Total Vehicles')).toBeNull();
		expect(container.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
	});

	test('with a vehicle the tabs render, and the page title stays Analytics on every tab', async () => {
		vehicleCount.value = 1;
		render(Page);

		expect(await screen.findByRole('tablist')).toBeTruthy();
		expect(screen.queryByText('Total Vehicles')).toBeNull();
		expect(screen.getByRole('heading', { level: 1, name: 'Analytics' })).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('tab', { name: 'Year in review' }));
		expect(screen.getByRole('heading', { level: 1, name: 'Analytics' })).toBeInTheDocument();
		expect(screen.getByRole('tab', { name: 'Year in review' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		expect(screen.queryByRole('heading', { name: 'Add a vehicle first' })).toBeNull();
	});
});
