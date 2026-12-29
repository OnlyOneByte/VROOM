import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const notify = vi.hoisted(() => vi.fn());
vi.mock('#lib/utils/error-handling.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/error-handling.ts')>()),
	handleErrorWithNotification: (...args: unknown[]) => notify(...args)
}));

type IdleChain = { cancelled: boolean; done: Promise<void> };
const idle = vi.hoisted(() => ({ chains: [] as IdleChain[] }));
vi.mock('#lib/utils/idle.ts', async importOriginal => {
	const actual = await importOriginal<typeof import('#lib/utils/idle.ts')>();
	return {
		...actual,
		loadWhenIdle: (loads: Parameters<typeof actual.loadWhenIdle>[0]) => {
			let finish: () => void = () => {};
			const chain: IdleChain = {
				cancelled: false,
				done: new Promise<void>(resolve => (finish = resolve))
			};
			idle.chains.push(chain);
			actual.loadWhenIdle([
				...loads.map(load => () => (chain.cancelled ? Promise.resolve() : load())),
				() => {
					finish();
					return Promise.resolve();
				}
			]);
		}
	};
});

async function drainIdleChains() {
	for (const chain of idle.chains) chain.cancelled = true;
	await Promise.all(idle.chains.map(chain => chain.done));
	idle.chains = [];
}

const menu = {
	requests: 0,
	fail: true,
	hold: null as Promise<void> | null
};
const requested = new Set<string>();
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/ShareVehicleDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/charts/ExpenseTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/VehiclePhotoCarousel.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/insurance/InsuranceTab.svelte', () => ({ default: () => {} }));

vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { list: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getPoliciesForVehicle: () => Promise.resolve([]) }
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
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: () => Promise.resolve(VEHICLE),
		getVehicleStats: () => Promise.resolve(null),
		getPhotos: () => Promise.resolve({ data: [] }),
		getPhotoThumbnailUrl: () => ''
	}
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: () => Promise.resolve({ fuelEfficiencyTrend: [] }) }
}));

const pause = () => new Promise(resolve => setTimeout(resolve, 200));

function screenWidth(wide: boolean) {
	vi.mocked(window.matchMedia).mockImplementation(
		query =>
			({
				matches: wide && query === '(min-width: 64rem)',
				addEventListener: vi.fn(),
				removeEventListener: vi.fn()
			}) as unknown as MediaQueryList
	);
}

async function importPage() {
	const testingLibrary = await import('@testing-library/svelte');
	const { default: Page } = await import('../+page.svelte');
	await import('#lib/components/expenses/ExpenseSearchFilters.svelte');
	await import('#lib/components/ui/popover/index.ts');
	return { testingLibrary, Page };
}

await importPage();

async function mount() {
	vi.resetModules();
	vi.doMock('#lib/components/vehicles/VehicleActionsMenu.svelte', async importOriginal => {
		menu.requests += 1;
		if (menu.hold) await menu.hold;
		if (menu.fail) throw new Error('chunk failed to load');
		return importOriginal();
	});
	vi.doMock('#lib/components/vehicles/FinanceTab.svelte', () => {
		requested.add('finance');
		return { default: () => {} };
	});
	const { testingLibrary, Page } = await importPage();
	onTestFinished(() => testingLibrary.cleanup());

	testingLibrary.render(Page, { props: { data: { vehicleId: 'v1' } } });
	const more = await testingLibrary.screen.findByRole('button', { name: 'More actions' });
	const prefetched = async () => {
		await testingLibrary.waitFor(() => expect(idle.chains).toHaveLength(1));
		await idle.chains[0]?.done;
	};
	return { ...testingLibrary, more, prefetched };
}

const narrowDefault = vi.mocked(window.matchMedia).getMockImplementation();

beforeEach(() => {
	menu.requests = 0;
	menu.fail = true;
	menu.hold = null;
	requested.clear();
	notify.mockClear();
});

afterEach(async () => {
	await drainIdleChains();
	if (narrowDefault) vi.mocked(window.matchMedia).mockImplementation(narrowDefault);
});

describe('the More actions menu is prefetched only where it can show', () => {
	test('on a wide screen, where the menu is hidden, the idle prefetch skips it', async () => {
		screenWidth(true);
		const { prefetched } = await mount();
		await prefetched();
		expect(requested.has('finance')).toBe(true);
		expect(menu.requests).toBe(0);
	});

	test('on a phone the idle prefetch loads it, and a failed prefetch says nothing', async () => {
		screenWidth(false);
		const { prefetched } = await mount();
		await prefetched();
		expect(menu.requests).toBe(1);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe('a failed menu load', () => {
	beforeEach(() => screenWidth(true));

	test('pressing More again while the load is still failing shows one error, not two', async () => {
		let release: () => void = () => {};
		menu.hold = new Promise(resolve => (release = resolve));
		const { more, fireEvent, waitFor } = await mount();

		await fireEvent.click(more);
		await fireEvent.click(more);
		await fireEvent.click(more);
		expect(more).toHaveAttribute('aria-expanded', 'true');

		release();
		await waitFor(() => expect(notify).toHaveBeenCalled());
		await pause();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(more).toHaveAttribute('aria-expanded', 'false');
	});

	test('leaves the menu closed, says so once, and the next press opens it', async () => {
		const { more, fireEvent, screen, waitFor } = await mount();

		await fireEvent.click(more);
		await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(notify.mock.calls[0]?.[1]).toBe("Couldn't open the actions menu");
		expect(more).toHaveAttribute('aria-expanded', 'false');
		expect(more).not.toHaveAttribute('aria-controls');
		expect(screen.queryByRole('dialog', { name: 'Vehicle actions' })).toBeNull();

		menu.fail = false;
		await fireEvent.click(more);
		const dialog = await screen.findByRole(
			'dialog',
			{ name: 'Vehicle actions' },
			{ timeout: 4000 }
		);
		expect(more).toHaveAttribute('aria-controls', dialog.id);
		expect(notify).toHaveBeenCalledTimes(1);
	});
});
