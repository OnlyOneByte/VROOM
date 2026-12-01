import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import type { FirstPaintRequests } from '../+page';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/insurance/InsuranceTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FinanceTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => ({ default: () => {} }));

const never = <T>() => new Promise<T>(() => {});

const api = vi.hoisted(() => ({
	getVehicle: vi.fn(),
	getVehicleStats: vi.fn(),
	getExpenseSummary: vi.fn(),
	getFuelEfficiency: vi.fn()
}));

vi.mock('#lib/services/reminder-api.ts', () => ({ reminderApi: { list: () => never() } }));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getPoliciesForVehicle: () => never() }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpensesByVehicle: () => never(),
		getExpenseSummary: api.getExpenseSummary
	}
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: api.getFuelEfficiency }
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: api.getVehicle,
		getVehicleStats: api.getVehicleStats,
		getPhotos: () => Promise.resolve({ data: [] }),
		getPhotoThumbnailUrl: () => ''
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

const Page = (await import('../+page.svelte')).default;

function startedRequests(vehicleId: string): FirstPaintRequests {
	return {
		vehicleId,
		vehicle: Promise.resolve(VEHICLE),
		summary: never(),
		stats: never(),
		yearStats: never(),
		fuelEfficiency: never()
	};
}

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset().mockImplementation(() => never());
});

describe('the vehicle page uses the requests its load already started', () => {
	test('draws the vehicle without asking the API again', async () => {
		render(Page, { props: { data: { vehicleId: 'v1', firstPaint: startedRequests('v1') } } });

		expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument();
		expect(api.getVehicle).not.toHaveBeenCalled();
		expect(api.getExpenseSummary).not.toHaveBeenCalled();
		expect(api.getVehicleStats).not.toHaveBeenCalled();
		expect(api.getFuelEfficiency).not.toHaveBeenCalled();
	});

	test('ignores requests started for another vehicle', async () => {
		api.getVehicle.mockResolvedValue(VEHICLE);

		render(Page, { props: { data: { vehicleId: 'v1', firstPaint: startedRequests('v2') } } });

		expect(await screen.findByRole('tab', { name: 'Overview' })).toBeInTheDocument();
		expect(api.getVehicle).toHaveBeenCalledExactlyOnceWith('v1');
		expect(api.getExpenseSummary).toHaveBeenCalledWith({ vehicleId: 'v1', period: 'all' });
	});
});

describe('the vehicle page load', () => {
	const unhandled = vi.fn();

	async function loadPage(options: { browser: boolean; mounted?: boolean }, search = '') {
		vi.resetModules();
		vi.doMock('$app/env', async importOriginal => ({
			...(await importOriginal<typeof import('$app/env')>()),
			browser: options.browser
		}));
		if (options.mounted) (await import('#lib/utils/app-mounted.ts')).markAppMounted();
		const { load } = await import('../+page');
		const data = (await load({
			params: { id: 'v1' },
			url: new URL(`http://localhost/vehicles/v1${search}`)
		} as never)) as Record<string, unknown>;
		await new Promise(resolve => setTimeout(resolve, 0));
		return data;
	}

	beforeEach(() => {
		unhandled.mockReset();
		process.on('unhandledRejection', unhandled);
	});

	afterEach(() => {
		process.off('unhandledRejection', unhandled);
		vi.doUnmock('$app/env');
	});

	test('on a cold load, starts the first-paint requests with the parameters the page asks for', async () => {
		api.getVehicleStats.mockRejectedValue(new Error('offline'));

		const data = await loadPage({ browser: true });

		expect((data['firstPaint'] as Record<string, unknown>)['vehicleId']).toBe('v1');
		expect(api.getVehicle).toHaveBeenCalledExactlyOnceWith('v1');
		expect(api.getExpenseSummary).toHaveBeenCalledExactlyOnceWith({
			vehicleId: 'v1',
			period: 'all'
		});
		expect(api.getVehicleStats.mock.calls).toEqual([
			['v1', 'all'],
			['v1', '1y']
		]);
		expect(api.getFuelEfficiency).toHaveBeenCalledExactlyOnceWith({ vehicleId: 'v1' });
		expect(unhandled).not.toHaveBeenCalled();
	});

	test('once the app is running, a hover preload or a client navigation starts nothing', async () => {
		const data = await loadPage({ browser: true, mounted: true });

		expect(data).toEqual({ vehicleId: 'v1' });
		expect(api.getVehicle).not.toHaveBeenCalled();
		expect(api.getExpenseSummary).not.toHaveBeenCalled();
		expect(api.getVehicleStats).not.toHaveBeenCalled();
		expect(api.getFuelEfficiency).not.toHaveBeenCalled();
	});

	test('starts nothing while rendering on the server', async () => {
		const data = await loadPage({ browser: false }, '?tab=odometer');

		expect(data).toEqual({ vehicleId: 'v1', tab: 'odometer' });
		expect(api.getVehicle).not.toHaveBeenCalled();
	});
});
