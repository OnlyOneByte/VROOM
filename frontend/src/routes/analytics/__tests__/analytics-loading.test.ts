import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';

vi.mock('#lib/components/analytics/fuel/FuelStatsTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => Promise.resolve(1) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		getSummary: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({})
}));

import Page from '../+page.svelte';

describe('analytics while the summary loads', () => {
	test('names the page and shows a skeleton shaped like a tab: tabs, filters, a summary line and a chart', async () => {
		const { container } = render(Page);

		expect(screen.getByRole('heading', { level: 1, name: 'Analytics' })).toBeInTheDocument();
		const loading = screen.getByTestId('analytics-loading');
		expect(loading).toHaveAttribute('aria-busy', 'true');
		expect(loading.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(6);
		expect(loading.lastElementChild).toHaveClass('h-[420px]');
		expect(container.querySelector('.min-h-screen')).toBeNull();
		expect(container.querySelector('[data-slot="card"]')).toBeNull();
		expect(screen.queryByRole('tablist')).toBeNull();
		expect(container.querySelector('.animate-spin')).toBeNull();
	});
});
