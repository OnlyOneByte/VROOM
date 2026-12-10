import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';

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

const failed = () => Promise.reject(new ApiError('boom', 500));

describe('retrying analytics after everything failed', () => {
	test('a Retry that fails again never shows the tab under the page error', async () => {
		summaryCall.mockImplementation(failed);
		render(Page);
		await screen.findByText("Couldn't load analytics");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible());

		let fail!: (_e: unknown) => void;
		summaryCall.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible();

		fail(new ApiError('boom', 500));
		await waitFor(() => expect(summaryCall).toHaveBeenCalledTimes(2));
		await new Promise(r => setTimeout(r, 50));
		expect(screen.getByText("Couldn't load analytics")).toBeVisible();
		expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible();
		expect(screen.queryByText('Loading the chart')).toBeNull();

		summaryCall.mockImplementation(() => Promise.resolve(SUMMARY));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText('Loading the chart')).toBeVisible();
		expect(screen.queryByText("Couldn't load analytics")).toBeNull();
	});
});
