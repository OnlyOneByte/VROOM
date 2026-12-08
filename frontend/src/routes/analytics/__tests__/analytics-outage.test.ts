import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';

const summaryCall = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExploreErrorStub.svelte')).default
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () => summaryCall()
	},
	getDefaultDateRange: () => ({})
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

beforeEach(() => {
	summaryCall.mockReset();
	summaryCall.mockImplementation(() => Promise.reject(new ApiError('boom', 500)));
});

describe('analytics when everything fails to load', () => {
	test('shows one error card with one Retry, and keeps the tabs', async () => {
		render(Page);

		await screen.findByText("Couldn't load analytics");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible());
		expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
		expect(screen.getByRole('tablist')).toBeInTheDocument();
	});

	test('marks the other tabs unavailable while the page error is up, and frees them after Retry', async () => {
		render(Page);
		await screen.findByText("Couldn't load analytics");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible());

		const fuel = screen.getByRole('tab', { name: 'Fuel & charging' });
		expect(fuel).toBeDisabled();
		expect(fuel).toHaveAccessibleDescription(/Couldn't load analytics/);
		const explore = screen.getByRole('tab', { name: 'Explore' });
		expect(explore).toBeEnabled();
		expect(explore).toHaveAttribute('aria-selected', 'true');

		summaryCall.mockImplementation(() => Promise.resolve(SUMMARY));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		await waitFor(() => expect(screen.getByRole('tab', { name: 'Fuel & charging' })).toBeEnabled());
		expect(screen.getByRole('tab', { name: 'Fuel & charging' })).not.toHaveAttribute(
			'aria-describedby'
		);
	});

	test("Retry reloads the summary and the open tab, and the tab's own error shows again if only it fails", async () => {
		render(Page);
		await screen.findByText("Couldn't load analytics");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible());
		const before = Number(screen.getByTestId('explore-mount').textContent);
		summaryCall.mockImplementation(() => Promise.resolve(SUMMARY));

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		await waitFor(() => expect(screen.queryByText("Couldn't load analytics")).toBeNull());
		expect(summaryCall).toHaveBeenCalledTimes(2);
		expect(Number((await screen.findByTestId('explore-mount')).textContent)).toBe(before + 1);
		expect(await screen.findByText("Couldn't load this chart")).toBeVisible();
	});
});
