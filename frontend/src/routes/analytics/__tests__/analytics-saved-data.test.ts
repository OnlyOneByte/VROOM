import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { cachedReads } from '#lib/stores/offline.svelte.ts';

const summaryCall = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExploreRetryStub.svelte')).default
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

afterEach(() => {
	cleanup();
	cachedReads.reset();
});

describe('analytics with saved data', () => {
	test('shows the saved-data notice over the tabs, and a retry clears it', async () => {
		summaryCall.mockImplementation(async () => {
			if (cachedReads.shown) cachedReads.note(Date.UTC(2026, 0, 2, 9, 30));
			return SUMMARY;
		});
		render(Page);

		const notice = await screen.findByTestId('cached-data-notice');
		expect(notice).toHaveTextContent('Showing what this device saved');
		expect(screen.getByTestId('analytics-tab-area')).toBeVisible();
		expect(screen.queryByText("Couldn't load analytics")).toBeNull();

		const callsBefore = summaryCall.mock.calls.length;
		summaryCall.mockImplementation(() => Promise.resolve(SUMMARY));
		await fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));

		await waitFor(() => expect(screen.queryByTestId('cached-data-notice')).toBeNull());
		expect(summaryCall.mock.calls.length).toBeGreaterThan(callsBefore);
	});

	test('a notice left over from another page does not show here', async () => {
		cachedReads.note(Date.UTC(2026, 0, 1));
		summaryCall.mockImplementation(() => Promise.resolve(SUMMARY));
		render(Page);

		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).toBeVisible());
		expect(screen.queryByTestId('cached-data-notice')).toBeNull();
	});
});
