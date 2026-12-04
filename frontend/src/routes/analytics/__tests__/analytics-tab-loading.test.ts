import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/components/analytics/YearEndTab.svelte', () => new Promise(() => {}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () => Promise.reject(new Error('offline'))
	},
	getDefaultDateRange: () => ({})
}));

const { default: Page } = await import('../+page.svelte');

describe('a tab whose code is still loading', () => {
	test('Year in review shows the page filters while its code loads, so nothing shifts later', async () => {
		render(Page);
		await fireEvent.click(await screen.findByRole('tab', { name: 'Year in review' }));
		const panel = await screen.findByRole('tabpanel');
		expect(panel.querySelector('.animate-spin')).not.toBeNull();
		expect(panel.querySelector('[aria-label="Analytics filters"]')).not.toBeNull();
	});
});
