import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: () => Promise.resolve() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/charts/ExpenseTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/VehiclePhotoCarousel.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FinanceTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/ShareVehicleDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/insurance/InsuranceTab.svelte', () => ({ default: () => {} }));

type OverviewProps = {
	vehicle: Vehicle | null;
	vehicleReminders: unknown[];
	onVehicleUpdated: (updated: Vehicle) => void;
};

const { overview, remindersFor } = vi.hoisted(() => ({
	overview: { props: null as OverviewProps | null },
	remindersFor: vi.fn()
}));

vi.mock('../VehicleOverviewTab.svelte', () => ({
	default: (_anchor: unknown, props: OverviewProps) => {
		overview.props = props;
	},
	loadOverviewModules: () =>
		Promise.resolve([
			null,
			null,
			{ attentionItems: () => [] },
			{ reminderApi: { list: remindersFor } },
			{ insuranceApi: { getPoliciesForVehicle: () => Promise.resolve([]) } }
		])
}));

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
	catalogModelId: null,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const { getVehicle } = vi.hoisted(() => ({ getVehicle: vi.fn() }));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: (...args: unknown[]) => getVehicle(...args),
		getVehicleStats: () => Promise.resolve(null),
		getPhotos: () => Promise.resolve({ data: [] }),
		getPhotoThumbnailUrl: () => ''
	}
}));

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: () => Promise.resolve({ fuelEfficiencyTrend: [] }) }
}));

import Page from '../+page.svelte';

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

const listening = new EventTarget();
const heard = (type: string) => listening.dispatchEvent(new Event(type));
const stubs = { add: window.addEventListener, remove: window.removeEventListener };

beforeEach(() => {
	vi.clearAllMocks();
	overview.props = null;
	window.addEventListener = listening.addEventListener.bind(listening);
	window.removeEventListener = listening.removeEventListener.bind(listening);
	getVehicle.mockResolvedValue(VEHICLE);
	remindersFor.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
	window.addEventListener = stubs.add;
	window.removeEventListener = stubs.remove;
});

describe('vehicle page refreshes', () => {
	test('a sync of reminders reloads the vehicle’s reminders', async () => {
		render(Page, { props: { data: { vehicleId: 'v1' } } });
		await settle();
		expect(remindersFor).toHaveBeenCalledTimes(1);

		heard('reminderssynced');
		await settle();

		expect(remindersFor).toHaveBeenCalledTimes(2);
		expect(remindersFor).toHaveBeenLastCalledWith({ vehicleId: 'v1' });
	});

	test('a sync during the first reminders load loads them again', async () => {
		let answerOld = (_: unknown[]) => {};
		remindersFor.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		render(Page, { props: { data: { vehicleId: 'v1' } } });
		await settle();

		remindersFor.mockResolvedValue([{ reminder: { id: 'new' } }]);
		heard('reminderssynced');
		await settle();
		answerOld([{ reminder: { id: 'old' } }]);
		await settle();

		expect(remindersFor).toHaveBeenCalledTimes(2);
		expect(overview.props?.vehicleReminders).toEqual([{ reminder: { id: 'new' } }]);
	});

	test('a vehicle answer older than a model picked here does not undo the pick', async () => {
		render(Page, { props: { data: { vehicleId: 'v1' } } });
		await settle();

		let answerOld = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		heard('vehiclessynced');
		await settle();
		overview.props?.onVehicleUpdated({
			...VEHICLE,
			nickname: 'Weekend Car',
			catalogModelId: 'model-2'
		} as Vehicle);
		answerOld(VEHICLE);
		await settle();

		expect(overview.props?.vehicle?.catalogModelId).toBe('model-2');
		expect(overview.props?.vehicle?.nickname).toBe('Weekend Car');
	});
});
