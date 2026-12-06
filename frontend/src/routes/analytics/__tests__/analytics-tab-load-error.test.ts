import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';

const failedChunk = vi.hoisted(() => () => {
	throw new Error('Failed to fetch dynamically imported module');
});

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', failedChunk);
vi.mock('#lib/components/analytics/fuel/FuelStatsTab.svelte', failedChunk);
vi.mock('#lib/components/analytics/CrossVehicleTab.svelte', failedChunk);
vi.mock('#lib/components/analytics/PerVehicleTab.svelte', failedChunk);
vi.mock('#lib/components/analytics/YearEndTab.svelte', failedChunk);
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () =>
			Promise.resolve({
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
			})
	},
	getDefaultDateRange: () => ({})
}));

const { default: Page } = await import('../+page.svelte');

describe('a tab whose code fails to load', () => {
	test.each(['Explore', 'Fuel & charging', 'Cross-vehicle', 'Per-vehicle', 'Year in review'])(
		'%s says so and offers a reload',
		async tab => {
			render(Page);
			await fireEvent.click(await screen.findByRole('tab', { name: tab }));
			const panel = await screen.findByRole('tabpanel');
			const card = within(panel);
			expect(await card.findByText(`Couldn't load ${tab}`)).toBeVisible();
			expect(card.getByText('Check your connection, then reload the page.')).toBeInTheDocument();
			expect(card.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
		}
	);

	test.each(['Explore', 'Year in review'])(
		'%s keeps the page filters above the error',
		async tab => {
			render(Page);
			await fireEvent.click(await screen.findByRole('tab', { name: tab }));
			const panel = await screen.findByRole('tabpanel');
			const error = await within(panel).findByText(`Couldn't load ${tab}`);
			const filters = panel.querySelector('[aria-label="Analytics filters"]');
			expect(filters).not.toBeNull();
			expect(
				filters!.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		}
	);
});
