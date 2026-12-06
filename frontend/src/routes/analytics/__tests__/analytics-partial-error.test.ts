import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('#lib/components/analytics/explore/ExploreTab.svelte', async () => ({
	default: (await import('./ExplorePartialErrorStub.svelte')).default
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () => Promise.reject(new ApiError('boom', 500))
	},
	getDefaultDateRange: () => ({})
}));

import Page from '../+page.svelte';

describe('analytics when the summary fails and a tab loads with one card in error', () => {
	test('keeps the loaded tab on screen next to the page error', async () => {
		render(Page);

		await screen.findByText("Couldn't load analytics");
		await screen.findByText("Couldn't load the ranking");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).toBeVisible());
		expect(screen.getByText('Running cost by month')).toBeVisible();
	});
});
