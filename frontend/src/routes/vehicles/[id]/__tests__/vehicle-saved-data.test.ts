import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: () => Promise.resolve() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/charts/ExpenseTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/VehiclePhotoCarousel.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FinanceTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/ShareVehicleDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => ({ default: () => {} }));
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

const { getVehicle, getVehicleStats, getPhotos } = vi.hoisted(() => ({
	getVehicle: vi.fn(),
	getVehicleStats: vi.fn(),
	getPhotos: vi.fn()
}));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: (...args: unknown[]) => getVehicle(...args),
		getVehicleStats: (...args: unknown[]) => getVehicleStats(...args),
		getPhotos: (...args: unknown[]) => getPhotos(...args),
		getPhotoThumbnailUrl: () => ''
	}
}));

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: () => Promise.resolve({ fuelEfficiencyTrend: [] }) }
}));

import Page from '../+page.svelte';
import { cachedReads } from '#lib/stores/offline.svelte.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

function servedFromDevice() {
	getVehicle.mockImplementation(async () => {
		if (cachedReads.shown) cachedReads.note(Date.UTC(2026, 0, 2, 9, 30));
		return VEHICLE;
	});
}

const listening = new EventTarget();
const heard = (type: string) => listening.dispatchEvent(new Event(type));
const stubs = { add: window.addEventListener, remove: window.removeEventListener };

beforeEach(() => {
	vi.clearAllMocks();
	window.addEventListener = listening.addEventListener.bind(listening);
	window.removeEventListener = listening.removeEventListener.bind(listening);
	appStore.clearNotifications();
	getVehicle.mockResolvedValue(VEHICLE);
	getVehicleStats.mockResolvedValue(null);
	getPhotos.mockResolvedValue({ data: [] });
});

afterEach(() => {
	cleanup();
	window.addEventListener = stubs.add;
	window.removeEventListener = stubs.remove;
	cachedReads.reset();
});

function renderPage() {
	return render(Page, { props: { data: { vehicleId: 'v1' } } });
}

describe('vehicle page with saved data', () => {
	test('shows the saved vehicle under the saved-data notice without loading photos or toasting', async () => {
		servedFromDevice();
		getVehicleStats.mockRejectedValue(new Error('stats down'));

		const screen = renderPage();
		await settle();

		const notice = await screen.findByTestId('cached-data-notice');
		expect(notice).toHaveTextContent('Showing what this device saved');
		expect(screen.getByRole('heading', { level: 1, name: /Daily Driver/ })).toBeInTheDocument();
		expect(screen.queryByTestId('vehicle-offline-notice')).not.toBeInTheDocument();
		expect(screen.queryByText("Couldn't load this vehicle")).not.toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /Edit/ })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
		expect(getPhotos).not.toHaveBeenCalled();
		expect(appStore.notifications.filter(n => n.type === 'error')).toEqual([]);
	});

	test('Try again loads the live vehicle and clears the notice', async () => {
		servedFromDevice();
		const screen = renderPage();
		const notice = await screen.findByTestId('cached-data-notice');

		getVehicle.mockResolvedValue(VEHICLE);
		await fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
		await settle();

		await waitFor(() => expect(screen.queryByTestId('cached-data-notice')).not.toBeInTheDocument());
		expect(getVehicle).toHaveBeenCalledTimes(2);
		expect(getPhotos).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('link', { name: /Edit/ })).toBeInTheDocument();
	});

	test('an open vehicle shows the edits a sync just sent', async () => {
		const screen = renderPage();
		await settle();

		getVehicle.mockResolvedValue({ ...VEHICLE, nickname: 'Weekend Car' });
		heard('vehiclessynced');
		await settle();

		expect(screen.getByRole('heading', { level: 1, name: /Weekend Car/ })).toBeInTheDocument();
	});

	test('a sync during the first load shows what it sent, not the older answer', async () => {
		let answerOld = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		const screen = renderPage();
		await settle();

		getVehicle.mockResolvedValue({ ...VEHICLE, nickname: 'Weekend Car' });
		heard('vehiclessynced');
		await settle();
		answerOld(VEHICLE);
		await settle();

		expect(screen.getByRole('heading', { level: 1, name: /Weekend Car/ })).toBeInTheDocument();
	});

	test('a first load that fails after a sync refreshed the vehicle shows the vehicle', async () => {
		let failOld = (_: Error) => {};
		getVehicle.mockImplementationOnce(() => new Promise((_, fail) => (failOld = fail)));
		const screen = renderPage();
		await settle();

		heard('vehiclessynced');
		await settle();
		failOld(new Error('down'));
		await settle();

		expect(screen.getByRole('heading', { level: 1, name: /Daily Driver/ })).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load this vehicle")).not.toBeInTheDocument();
	});

	test('a vehicle that failed to load waits for Try again after a sync', async () => {
		getVehicle.mockRejectedValue(new Error('down'));
		renderPage();
		await settle();
		const calls = getVehicle.mock.calls.length;

		heard('vehiclessynced');
		await settle();

		expect(getVehicle).toHaveBeenCalledTimes(calls);
	});

	test('a live load shows no notice and loads photos', async () => {
		const screen = renderPage();
		await settle();

		expect(screen.getByRole('heading', { level: 1, name: /Daily Driver/ })).toBeInTheDocument();
		expect(screen.queryByTestId('cached-data-notice')).not.toBeInTheDocument();
		expect(screen.getByRole('link', { name: /Edit/ })).toBeInTheDocument();
		expect(getPhotos).toHaveBeenCalledTimes(1);
	});
});
