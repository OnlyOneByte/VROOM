import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import AnalyticsFilterSheet from '../AnalyticsFilterSheet.svelte';
import { DEFAULT_RANGE } from '../analytics-filters';

describe('the Cars filter', () => {
	test('two cars both called "Daily" can be told apart by their second line', async () => {
		render(AnalyticsFilterSheet, {
			props: {
				menu: 'cars',
				side: 'bottom',
				filters: { range: DEFAULT_RANGE, cars: [] },
				vehicles: [
					{ id: 'mine', name: 'Daily', meta: '2020 Toyota Camry' },
					{ id: 'theirs', name: 'Daily', meta: '2020 Toyota Camry · Shared by Sam' }
				],
				onChange: vi.fn()
			}
		});

		const mine = await screen.findByRole('checkbox', { name: 'Daily 2020 Toyota Camry' });
		const theirs = screen.getByRole('checkbox', {
			name: 'Daily 2020 Toyota Camry · Shared by Sam'
		});
		expect(mine).not.toBe(theirs);
	});
});
