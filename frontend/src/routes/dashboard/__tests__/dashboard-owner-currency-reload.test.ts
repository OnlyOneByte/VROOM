import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import type { ExpenseSummary, ReceivedShare, Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import type { VehicleRow } from '#lib/components/dashboard/dashboard-data.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

let heroProps: Record<string, unknown> = {};
let rowsProps: Record<string, unknown> = {};
let sharedWithMeProps: Record<string, unknown> = {};
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/DashboardHero.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		heroProps = props;
	}
}));
vi.mock('#lib/components/dashboard/VehicleRowsCard.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		rowsProps = props;
	}
}));
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		sharedWithMeProps = props;
	}
}));

const listReceived = vi.fn<() => Promise<ReceivedShare[]>>();
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () => listReceived(),
		listNotifications: () => Promise.resolve([])
	}
}));

const getVehicles = vi.fn<() => Promise<Vehicle[]>>();
const getExpenseSummary = vi.fn<(query: { vehicleId?: string }) => Promise<ExpenseSummary>>();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => getVehicles(),
		getPhotoThumbnailUrl: () => ''
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseCount: () => Promise.resolve(0),
		getExpenseSummary: (query: { vehicleId?: string }) => getExpenseSummary(query),
		getAllExpenses: () =>
			Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 4, offset: 0 } })
	}
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([]),
		getRecurringCost: () => Promise.resolve({ count: 0, monthlyTotal: 0 })
	}
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getAllPolicies: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve(null) }
}));

import Page from '../+page.svelte';

const STAMP = '2024-01-01T12:00:00.000Z';
const OWN_TOTAL = 100;

function summaryOf(vehicleId: string, amount: number, currency: string): ExpenseSummary {
	return {
		totalAmount: amount,
		expenseCount: 1,
		recentAmount: amount,
		monthlyAverage: amount,
		categoryBreakdown: [{ category: 'fuel', amount, count: 1 }],
		monthlyTrend: [],
		costBuckets: {
			ownershipTotal: 0,
			runningTotal: amount,
			previous: null,
			byVehicle: [{ vehicleId, ownershipTotal: 0, runningTotal: amount, previous: null }]
		},
		currency
	};
}

function sharedCar(id: string, model: string, ownerCurrency: string): Vehicle {
	return {
		id,
		userId: 'owner-sam',
		make: 'Ford',
		model,
		year: 2021,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		ownerCurrency,
		sharedAccess: { level: 'viewer', sharedBy: 'Sam', shareId: `share-${id}` },
		createdAt: STAMP,
		updatedAt: STAMP
	} satisfies Vehicle;
}

const pendingRoadsterShare = {
	id: 'share-roadster',
	vehicleId: 'roadster',
	ownerId: 'owner-sam',
	sharedWithId: 'me',
	level: 'viewer',
	status: 'pending',
	createdAt: STAMP,
	updatedAt: STAMP,
	vehicleName: '2021 Ford Roadster',
	sharedBy: 'Sam'
} satisfies ReceivedShare;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

let summaryCurrency: Record<string, string> = {};
const SHARED_SPEND: Record<string, number> = { van: 40, truck: 30, roadster: 25 };

function changePeriod(period: TimePeriod) {
	(heroProps['onPeriodChange'] as (p: TimePeriod) => void)(period);
}

function card(id: string) {
	const row = (rowsProps['rows'] as VehicleRow[] | undefined)?.find(r => r.id === id);
	return row ? { spend: row.spend, currency: row.currency } : undefined;
}

function cardIds() {
	return ((rowsProps['rows'] as VehicleRow[] | undefined) ?? []).map(row => row.id).sort();
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
	heroProps = {};
	rowsProps = {};
	sharedWithMeProps = {};
	summaryCurrency = { van: 'USD', truck: 'USD', roadster: 'USD' };
	listReceived.mockReset();
	listReceived.mockResolvedValue([]);
	getVehicles.mockReset();
	getVehicles.mockResolvedValue([sharedCar('van', 'Transit', 'USD')]);
	getExpenseSummary.mockReset();
	getExpenseSummary.mockImplementation(({ vehicleId }) =>
		Promise.resolve(
			vehicleId
				? summaryOf(vehicleId, SHARED_SPEND[vehicleId] ?? 0, summaryCurrency[vehicleId] ?? 'USD')
				: summaryOf('own', OWN_TOTAL, 'USD')
		)
	);
});

describe('dashboard after a shared car owner changes currency', () => {
	test('a period change whose summary reports a new currency shows the card in it while the one list reload is pending', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));
		expect(card('van')).toEqual({ spend: 40, currency: 'USD' });
		expect(getVehicles).toHaveBeenCalledTimes(1);

		const reload = deferred<Vehicle[]>();
		getVehicles.mockReturnValueOnce(reload.promise);
		summaryCurrency = { van: 'EUR' };
		changePeriod('7d');

		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(heroProps['total']).toBe(OWN_TOTAL);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);

		reload.resolve([sharedCar('van', 'Transit', 'EUR')]);
		await settle();
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(getVehicles).toHaveBeenCalledTimes(2);
	});

	test('a first load whose summary already reports another currency than the list labels the card by the summary and reloads once', async () => {
		const reload = deferred<Vehicle[]>();
		getVehicles
			.mockResolvedValueOnce([sharedCar('van', 'Transit', 'USD')])
			.mockReturnValueOnce(reload.promise);
		summaryCurrency = { van: 'EUR' };

		render(Page);
		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(heroProps['total']).toBe(OWN_TOTAL);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);

		reload.resolve([sharedCar('van', 'Transit', 'EUR')]);
		await settle();
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(getVehicles).toHaveBeenCalledTimes(2);
	});

	test('a failed list reload still leaves the card in the currency of its summary', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));
		getVehicles.mockRejectedValueOnce(new Error('offline'));

		summaryCurrency = { van: 'EUR' };
		changePeriod('7d');

		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		await settle();
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);
		expect(heroProps['total']).toBe(OWN_TOTAL);
	});

	test('a period change in the same currency keeps the card in it and leaves the vehicle list alone', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));

		changePeriod('7d');

		await waitFor(() => expect(heroProps['period']).toBe('7d'));
		await waitFor(() => expect(heroProps['isUpdating']).toBe(false));
		expect(card('van')).toEqual({ spend: 40, currency: 'USD' });
		expect(heroProps['total']).toBe(140);
		expect(getVehicles).toHaveBeenCalledTimes(1);
	});

	test('a reload that still lists the old currency is not retried and the card keeps the summary currency', async () => {
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));

		summaryCurrency = { van: 'EUR' };
		changePeriod('7d');

		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		await settle();
		expect(getVehicles).toHaveBeenCalledTimes(2);
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 40 }]);
	});

	test('two cars of one owner keep the currency each summary reports after the list reloads in the new one', async () => {
		getVehicles.mockResolvedValue([
			sharedCar('van', 'Transit', 'USD'),
			sharedCar('truck', 'Ranger', 'USD')
		]);
		summaryCurrency = { van: 'USD', truck: 'EUR' };
		const reload = deferred<Vehicle[]>();
		getVehicles
			.mockResolvedValueOnce([
				sharedCar('van', 'Transit', 'USD'),
				sharedCar('truck', 'Ranger', 'USD')
			])
			.mockReturnValueOnce(reload.promise);

		render(Page);
		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));
		reload.resolve([sharedCar('van', 'Transit', 'EUR'), sharedCar('truck', 'Ranger', 'EUR')]);
		await settle();

		expect(card('van')).toEqual({ spend: 40, currency: 'USD' });
		expect(card('truck')).toEqual({ spend: 30, currency: 'EUR' });
		expect(heroProps['total']).toBe(140);
		expect(heroProps['keptApart']).toEqual([{ currency: 'EUR', amount: 30 }]);
	});

	test('a list reload answered after a newer full load does not replace the cars that load showed', async () => {
		listReceived.mockResolvedValue([pendingRoadsterShare]);
		render(Page);
		await waitFor(() => expect(heroProps['total']).toBe(140));

		const staleReload = deferred<Vehicle[]>();
		getVehicles.mockReturnValueOnce(staleReload.promise);
		summaryCurrency = { van: 'EUR', roadster: 'USD' };
		changePeriod('7d');
		await waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(2));

		getVehicles.mockResolvedValueOnce([
			sharedCar('van', 'Transit', 'EUR'),
			sharedCar('roadster', 'Roadster', 'USD')
		]);
		listReceived.mockResolvedValue([]);
		(sharedWithMeProps['onAccepted'] as (share: ReceivedShare) => void)(pendingRoadsterShare);
		await waitFor(() => expect(cardIds()).toEqual(['roadster', 'van']));
		await waitFor(() => expect(heroProps['total']).toBe(125));

		staleReload.resolve([sharedCar('van', 'Transit', 'USD')]);
		await settle();

		expect(cardIds()).toEqual(['roadster', 'van']);
		expect(card('roadster')).toEqual({ spend: 25, currency: 'USD' });
		expect(card('van')).toEqual({ spend: 40, currency: 'EUR' });
		expect(heroProps['total']).toBe(125);
		expect(getVehicles).toHaveBeenCalledTimes(3);
	});
});
