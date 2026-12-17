import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { ExpenseSummary } from '#lib/types/index.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import CostPerMileHero from '../CostPerMileHero.svelte';

function summary(overrides: Partial<ExpenseSummary> = {}): ExpenseSummary {
	return {
		totalAmount: 13061,
		expenseCount: 61,
		recentAmount: 500.79,
		monthlyAverage: 544.2,
		categoryBreakdown: [
			{ category: 'financial', amount: 10154, count: 24 },
			{ category: 'fuel', amount: 1900, count: 30 },
			{ category: 'maintenance', amount: 1007, count: 7 }
		],
		monthlyTrend: [],
		costBuckets: { ownershipTotal: 10154, runningTotal: 2907, previous: null, byVehicle: [] },
		...overrides
	};
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('CostPerMileHero', () => {
	test('the dial gives the total once, the sentence the split once, and the legend is a colour key', () => {
		render(CostPerMileHero, {
			summary: summary(),
			distance: 22360,
			distanceUnit: 'miles',
			name: 'Daily Driver'
		});

		expect(screen.getByText('What a mile really costs, all in')).toBeInTheDocument();
		expect(screen.getByTestId('cost-sentence')).toHaveTextContent(
			'Daily Driver costs 13¢ a mile to run and 45¢ to own, over 22,360 miles.'
		);
		expect(screen.getByTestId('cost-sentence')).not.toHaveTextContent('58¢');
		const key = screen.getByRole('list', { name: 'Dial key' });
		expect(key).toHaveTextContent(/^Running\s*Ownership$/);
		const swatches = key.querySelectorAll('span[aria-hidden="true"]');
		expect(swatches).toHaveLength(2);
		for (const swatch of swatches) {
			expect(swatch).toHaveClass('forced-colors:forced-color-adjust-none');
		}
		const dial = screen.getByRole('img', {
			name: 'True cost per mile, all in: 58¢; running 13¢, ownership 45¢; on a 0 to 80¢ scale'
		});
		expect(dial).toHaveTextContent('ALL-IN ¢/MI');
		expect(dial).toHaveTextContent('58¢');
		expect(screen.getByRole('img', { name: '$501' })).toBeInTheDocument();
		expect(screen.getByRole('img', { name: '$544' })).toBeInTheDocument();
		expect(screen.getByRole('img', { name: '$13,061' })).toBeInTheDocument();
		expect(screen.getAllByRole('term').map(t => t.textContent)).toEqual([
			'Last 30 days',
			'Per month',
			'All time'
		]);
	});

	test('a currency without cents and a km car use the currency on the dial and in the sentence', () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			currencyUnit: 'EUR'
		} as NonNullable<typeof settingsStore.settings>);
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 0, runningTotal: 300, previous: null, byVehicle: [] }
			}),
			distance: 1500,
			distanceUnit: 'kilometers'
		});

		expect(screen.getByTestId('cost-sentence')).toHaveTextContent(
			'This car has only running costs over 1,500 km so far, and no ownership costs logged.'
		);
		const dial = screen.getByRole('img', {
			name: 'True cost per km: €0.20, all running; on a 0 to €0.80 scale'
		});
		expect(dial).toHaveTextContent('ALL-IN €/KM');
		expect(screen.getByRole('list', { name: 'Dial key' })).not.toHaveTextContent('Ownership');
	});

	test("a shared car kept in the owner's currency reads in that currency, not the viewer's", () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			currencyUnit: 'USD'
		} as NonNullable<typeof settingsStore.settings>);
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 0, runningTotal: 300, previous: null, byVehicle: [] }
			}),
			distance: 1500,
			distanceUnit: 'miles',
			currency: 'EUR'
		});

		const dial = screen.getByRole('img', {
			name: 'True cost per mile: €0.20, all running; on a 0 to €0.80 scale'
		});
		expect(dial).toHaveTextContent('ALL-IN €/MI');
		expect(screen.getByRole('img', { name: '€13,061' })).toBeInTheDocument();
	});

	test('the dial caption names the currency the same way its value does', () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			currencyUnit: 'CAD'
		} as NonNullable<typeof settingsStore.settings>);
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 0, runningTotal: 21300, previous: null, byVehicle: [] }
			}),
			distance: 10000,
			distanceUnit: 'miles'
		});
		const dial = screen.getByRole('img', { name: /CA\$2\.13, all running/ });
		expect(dial).toHaveTextContent('ALL-IN CA$/MI');
	});

	test('a cost past 80¢ widens the dial instead of pegging it', () => {
		const { container } = render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 6000, runningTotal: 3000, previous: null, byVehicle: [] }
			}),
			distance: 10000,
			distanceUnit: 'miles'
		});

		screen.getByRole('img', { name: /all in: 90¢.*; on a 0 to 120¢ scale$/ });
		const labels = [...container.querySelectorAll('text.dial-figure')].map(t => t.textContent);
		expect(labels).toEqual(['0', '30', '60', '90', '120']);
	});

	test('a cost that rounds to a dollar reads $1.00, never 100¢', () => {
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 0, runningTotal: 9960, previous: null, byVehicle: [] }
			}),
			distance: 10000,
			distanceUnit: 'miles'
		});
		const dial = screen.getByRole('img', { name: /\$1\.00, all running/ });
		expect(dial).toHaveTextContent('ALL-IN $/MI');
		expect(dial).toHaveTextContent('$1.00');
		expect(document.body.textContent).not.toContain('100¢');
	});

	test('from a dollar a mile up, the sentence, legend and dial read in dollars', () => {
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: 8300, runningTotal: 21300, previous: null, byVehicle: [] }
			}),
			distance: 10000,
			distanceUnit: 'miles',
			name: 'Daily Driver'
		});

		expect(screen.getByTestId('cost-sentence')).toHaveTextContent(
			'Daily Driver costs $2.13 a mile to run and 83¢ to own, over 10,000 miles.'
		);
		const dial = screen.getByRole('img', {
			name: 'True cost per mile, all in: $2.96; running $2.13, ownership 83¢; on a 0 to $4.00 scale'
		});
		expect(dial).toHaveTextContent('ALL-IN $/MI');
		expect(dial).not.toHaveTextContent('296');
	});

	test('with no distance yet it says what is missing, with no dial', () => {
		render(CostPerMileHero, {
			summary: summary(),
			distance: null,
			distanceUnit: 'miles',
			logMileageHref: '/vehicles/v1/odometer/new'
		});

		expect(
			screen.getByText('Log a newer odometer reading to see cost per mile')
		).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Add an odometer reading' })).toHaveAttribute(
			'href',
			'/vehicles/v1/odometer/new'
		);
		expect(screen.getByRole('img', { name: '$13,061' })).toBeInTheDocument();
		expect(screen.queryByRole('img', { name: /all in/ })).toBeNull();
	});

	test('a negative ownership total counts as none, so the figures agree', () => {
		render(CostPerMileHero, {
			summary: summary({
				costBuckets: { ownershipTotal: -500, runningTotal: 3000, previous: null, byVehicle: [] }
			}),
			distance: 10000,
			distanceUnit: 'miles'
		});

		expect(screen.getByTestId('cost-sentence')).toHaveTextContent(
			'This car has only running costs over 10,000 miles so far, and no ownership costs logged.'
		);
		expect(screen.getByRole('img', { name: /: 30¢, all running/ })).toHaveTextContent('30¢');
		expect(screen.getByRole('list', { name: 'Dial key' })).not.toHaveTextContent('Ownership');
	});

	test('reserves the dial and drums while loading, with the labels already in place', () => {
		const { container } = render(CostPerMileHero, {
			summary: null,
			distance: null,
			distanceUnit: 'miles'
		});

		expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(7);
		expect(screen.getByText('Loading cost per mile')).toBeInTheDocument();
		expect(screen.getByText('What a mile really costs, all in')).toBeInTheDocument();
		expect(screen.getAllByRole('term').map(t => t.textContent)).toEqual([
			'Last 30 days',
			'Per month',
			'All time'
		]);
	});

	test('waits for the distance instead of showing the missing-mileage message', () => {
		render(CostPerMileHero, {
			summary: summary(),
			distance: null,
			distanceLoading: true,
			distanceUnit: 'miles',
			logMileageHref: '/vehicles/v1/odometer/new'
		});

		expect(screen.getByText('Loading cost per mile')).toBeInTheDocument();
		expect(screen.queryByText(/odometer reading/)).toBeNull();
	});

	test('says when the distance could not load, with Retry instead of asking for a new reading', () => {
		const onRetryDistance = vi.fn();
		render(CostPerMileHero, {
			summary: summary(),
			distance: null,
			distanceError: 'Check your connection and try again.',
			onRetryDistance,
			distanceUnit: 'miles',
			logMileageHref: '/vehicles/v1/odometer/new'
		});

		expect(screen.getByRole('alert')).toHaveTextContent("Cost per mile isn't available right now");
		expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: 'Add an odometer reading' })).toBeNull();
	});
});
