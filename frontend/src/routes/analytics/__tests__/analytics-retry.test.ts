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

describe('retrying analytics after everything failed', () => {
	test('keeps the reloading tab hidden behind the page error until the summary answers', async () => {
		summaryCall.mockImplementation(() => Promise.reject(new ApiError('boom', 500)));
		render(Page);
		await screen.findByText("Couldn't load analytics");
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible());

		let fail!: (_e: unknown) => void;
		summaryCall.mockImplementation(() => new Promise((_resolve, reject) => (fail = reject)));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		expect(await screen.findByText('Loading the chart')).not.toBeVisible();
		expect(screen.getByTestId('analytics-tab-area')).not.toBeVisible();

		fail(new ApiError('boom', 500));
		await waitFor(() => expect(screen.getByTestId('analytics-tab-area')).toBeVisible());
		expect(screen.getByText("Couldn't load analytics")).toBeVisible();
	});
});
