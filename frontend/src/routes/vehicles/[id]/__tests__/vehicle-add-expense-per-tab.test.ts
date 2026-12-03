import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/vehicles/FinanceTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/charts/ExpenseTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/VehiclePhotoCarousel.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/insurance/InsuranceTab.svelte', () => ({ default: () => {} }));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpensesByVehicle: () => Promise.resolve({ data: [], pagination: { totalCount: 0 } }),
		getExpenseSummary: () =>
			Promise.resolve({
				totalAmount: 0,
				expenseCount: 0,
				recentAmount: 0,
				monthlyAverage: 0,
				categoryBreakdown: [],
				monthlyTrend: []
			})
	}
}));

const VEHICLE = {
	id: 'v1',
	userId: 'u1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	nickname: 'Daily Driver',
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const served = { vehicle: VEHICLE };

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: () => Promise.resolve(served.vehicle),
		getVehicleStats: () => Promise.resolve(null),
		getPhotos: () => Promise.resolve({ data: [] }),
		getPhotoThumbnailUrl: () => ''
	}
}));

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: () => Promise.resolve({ fuelEfficiencyTrend: [] }) }
}));

import Page from '../+page.svelte';

function headerAddExpense(): HTMLElement[] {
	return screen
		.queryAllByRole('link', { name: 'Add expense' })
		.filter(link => link.classList.contains('max-sm:w-10'));
}

function pageAddExpenseActions(): number {
	return headerAddExpense().length;
}

describe('vehicle page Add Expense action per tab', () => {
	test('the header action shows on every tab but Odometer', async () => {
		render(Page, { props: { data: { vehicleId: 'v1' } } });
		await screen.findByRole('tab', { name: 'Odometer' });

		expect(pageAddExpenseActions()).toBe(1);
		expect(headerAddExpense()[0]).not.toHaveClass('fixed', 'hidden');
		expect(headerAddExpense()[0]).toHaveClass('lg:hidden');

		for (const tab of ['Expenses', 'Finance']) {
			await fireEvent.click(screen.getByRole('tab', { name: tab }));
			await waitFor(() => expect(pageAddExpenseActions()).toBe(1));
		}

		await fireEvent.click(screen.getByRole('tab', { name: 'Odometer' }));
		await waitFor(() => expect(pageAddExpenseActions()).toBe(0));

		await fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
		await waitFor(() => expect(pageAddExpenseActions()).toBe(1));
	});

	test("the nav's Add expense gets this car's link, per tab, and loses it when the page closes", async () => {
		const { unmount } = render(Page, { props: { data: { vehicleId: 'v1' } } });
		await screen.findByRole('tab', { name: 'Odometer' });

		await waitFor(() => expect(appStore.addExpenseQuery).toMatch(/^\?vehicleId=v1&/));
		expect(headerAddExpense()[0]?.getAttribute('href')).toBe(
			`/expenses/new${appStore.addExpenseQuery}`
		);

		await fireEvent.click(screen.getByRole('tab', { name: 'Finance' }));
		await waitFor(() => expect(appStore.addExpenseQuery).toContain('category=financial'));

		await fireEvent.click(screen.getByRole('tab', { name: 'Odometer' }));
		await waitFor(() => expect(appStore.addExpenseQuery).toBe(''));

		await fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
		await waitFor(() => expect(appStore.addExpenseQuery).toContain('vehicleId=v1'));
		unmount();
		expect(appStore.addExpenseQuery).toBe('');
	});

	test('a new ?tab= on the same car opens that tab; an unchanged one leaves the chosen tab', async () => {
		const { rerender, unmount } = render(Page, { props: { data: { vehicleId: 'v1' } } });
		const selected = () =>
			screen.getAllByRole('tab').find(tab => tab.getAttribute('aria-selected') === 'true')
				?.textContent;
		await screen.findByRole('tab', { name: 'Odometer' });
		expect(selected()).toContain('Overview');

		await rerender({ data: { vehicleId: 'v1', tab: 'odometer' } });
		await waitFor(() => expect(selected()).toContain('Odometer'));

		await fireEvent.click(screen.getByRole('tab', { name: 'Finance' }));
		await waitFor(() => expect(selected()).toContain('Finance'));
		await rerender({ data: { vehicleId: 'v1', tab: 'odometer' } });
		expect(selected()).toContain('Finance');

		await rerender({ data: { vehicleId: 'v1' } });
		await waitFor(() => expect(selected()).toContain('Overview'));
		unmount();
	});

	test("on a car the user can only view, there's no Add expense and the nav's stays plain", async () => {
		served.vehicle = {
			...VEHICLE,
			sharedAccess: { level: 'viewer' },
			rules: [['vehicle.read', 'Vehicle']]
		} as unknown as Vehicle;
		try {
			const { unmount } = render(Page, { props: { data: { vehicleId: 'v1' } } });
			await screen.findByRole('heading', { level: 1, name: 'Daily Driver' });
			expect(pageAddExpenseActions()).toBe(0);
			expect(appStore.addExpenseQuery).toBe('');
			unmount();
		} finally {
			served.vehicle = VEHICLE;
		}
	});
});
