import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type { Expense, UserSettingsResponse, Vehicle } from '#lib/types/index.ts';
import type { settingsApi } from '#lib/services/settings-api.ts';
import type { vehicleApi } from '#lib/services/vehicle-api.ts';
import type { expenseApi } from '#lib/services/expense-api.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { rememberSeenExpenses } from '#lib/utils/sync/queued-changes.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

const {
	nav,
	getSettings,
	getVehicles,
	getVehicle,
	getExpense,
	updateExpense,
	getExpensesByVehicle,
	getPhotos
} = vi.hoisted(() => {
	const emptyPage = () => ({
		data: [],
		pagination: { totalCount: 0, limit: 20, offset: 0, hasMore: false }
	});
	return {
		nav: { snapshots: [] as Snapshot[] },
		getSettings: vi.fn<(typeof settingsApi)['getSettings']>(),
		getVehicles: vi.fn<(typeof vehicleApi)['getVehicles']>(),
		getVehicle: vi.fn<(typeof vehicleApi)['getVehicle']>(),
		getExpense: vi.fn<(typeof expenseApi)['getExpense']>(),
		updateExpense: vi.fn<(typeof expenseApi)['updateExpense']>(),
		getExpensesByVehicle: vi.fn<(typeof expenseApi)['getExpensesByVehicle']>(() =>
			Promise.resolve(emptyPage())
		),
		getPhotos: vi.fn<(typeof expenseApi)['getPhotos']>(() => Promise.resolve(emptyPage()))
	};
});

vi.mock('$app/navigation', () => ({
	snapshot: (options: Snapshot) => nav.snapshots.push(options),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

vi.mock('#lib/services/settings-api.ts', async importOriginal => {
	const actual = await importOriginal<typeof import('#lib/services/settings-api.ts')>();
	return { ...actual, settingsApi: { ...actual.settingsApi, getSettings } };
});
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles, getVehicle } }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpense,
		updateExpense,
		createExpense: vi.fn(),
		deleteExpense: vi.fn(),
		getSplitExpense: vi.fn(),
		updateSplitExpense: vi.fn(),
		getExpensesByVehicle,
		getPhotos,
		getPhotoThumbnailUrl: vi.fn(() => ''),
		uploadPhoto: vi.fn(),
		deletePhoto: vi.fn()
	}
}));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

const CAMRY: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

const CIVIC: Vehicle = { ...CAMRY, id: 'v2', make: 'Honda', model: 'Civic', year: 2021 };

const EXPENSE: Expense = {
	id: 'e1',
	canEdit: true,
	canDelete: true,
	vehicleId: 'v1',
	userId: 'u1',
	tags: [],
	category: 'maintenance',
	amount: 79.99,
	date: dateOnlyToISO('2026-05-10'),
	description: 'Oil change',
	createdAt: '2026-05-10T12:00:00.000Z',
	updatedAt: '2026-05-10T12:00:00.000Z'
};

const LOADED_SETTINGS: UserSettingsResponse = {
	userId: 'u1',
	unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
	currencyUnit: 'USD',
	themePreference: 'system',
	language: null,
	businessMileageRate: 0,
	autoBackupEnabled: false,
	backupFrequency: 'weekly',
	syncOnInactivity: false,
	syncInactivityMinutes: 5,
	storageConfig: null,
	backupConfig: null,
	providerDefaults: null,
	communityStatsOptIn: false,
	communityStatsConsentedAt: null,
	communityRegion: null,
	communityStatsMode: 'off',
	communityStatsMinGroup: 5,
	backupPhotosAvailable: false,
	locationEnabled: false,
	locationConsentedAt: null,
	locationPrecision: 'exact',
	locationAutoTag: false,
	locationRetentionDays: null,
	checkinSettings: { intervalMin: 5, distanceM: 100, wakeLock: false },
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => {
		resolve = r;
	});
	return { promise, resolve };
}

function amountField(): HTMLInputElement {
	const el = document.getElementById('amount');
	if (!(el instanceof HTMLInputElement)) throw new Error('no amount field');
	return el;
}

function newExpenseSnapshot(): Snapshot {
	const found = nav.snapshots.find(s => s.id === 'expense-form');
	if (!found) throw new Error('no new-expense snapshot');
	return found;
}

let pendingSettings = deferred<UserSettingsResponse>();

beforeEach(() => {
	nav.snapshots = [];
	sessionStorage.clear();
	pendingSettings = deferred<UserSettingsResponse>();
	getSettings.mockImplementation(() => pendingSettings.promise);
	getVehicle.mockResolvedValue(CAMRY);
	getExpense.mockResolvedValue(EXPENSE);
});

afterEach(async () => {
	cleanup();
	onlineStatus.current = true;
	authStore.clearUser();
	pendingSettings.resolve(LOADED_SETTINGS);
	getSettings.mockResolvedValue(LOADED_SETTINGS);
	await settingsStore.load();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function settingsNotLoaded() {
	settingsStore.reset();
}

function settingsLoaded() {
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue(LOADED_SETTINGS);
}

function saveUnavailable() {
	expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
	expect(document.getElementById('amount')).toBeNull();
}

describe('the expense form opening reads', () => {
	test('asks for the vehicles while GET /settings is still pending', async () => {
		settingsNotLoaded();
		getVehicles.mockResolvedValue([CAMRY]);
		render(ExpenseForm, { props: {} });

		await vi.waitFor(() => expect(getVehicles).toHaveBeenCalled());
		expect(getSettings).toHaveBeenCalledTimes(1);
	});

	test('in edit mode asks for the expense while GET /vehicles is still pending', async () => {
		settingsLoaded();
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockImplementation(() => vehicles.promise);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getExpense).toHaveBeenCalledWith('e1'));
		vehicles.resolve([CAMRY]);
		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
	});

	test('in edit mode starts settings, vehicles and the expense together', async () => {
		settingsNotLoaded();
		getVehicles.mockImplementation(() => new Promise(() => {}));
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => {
			expect(getSettings).toHaveBeenCalledTimes(1);
			expect(getVehicles).toHaveBeenCalled();
			expect(getExpense).toHaveBeenCalledWith('e1');
		});
	});

	test('reuses settings the store already holds instead of asking again', async () => {
		settingsLoaded();
		getVehicles.mockResolvedValue([CAMRY]);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
		expect(getSettings).not.toHaveBeenCalled();
	});

	test('picks no vehicle while settings are pending, so Back and Forward keep the car from the link', async () => {
		authStore.setUser({
			id: 'u1',
			email: 'ada@example.com',
			displayName: 'Ada',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		settingsNotLoaded();
		getVehicles.mockResolvedValue([CAMRY, CIVIC]);
		getVehicle.mockImplementation(async id => (id === 'v2' ? CIVIC : CAMRY));
		render(ExpenseForm, { props: { preselectedVehicleId: 'v2' } });
		await vi.waitFor(() => expect(getVehicles).toHaveBeenCalled());
		await new Promise(resolve => setTimeout(resolve, 20));
		const key = newExpenseSnapshot().capture();

		cleanup();
		nav.snapshots = [];
		render(ExpenseForm, { props: { preselectedVehicleId: 'v2' } });
		newExpenseSnapshot().restore(key);
		pendingSettings.resolve(LOADED_SETTINGS);

		await vi.waitFor(() => expect(getVehicle).toHaveBeenCalledWith('v2'));
		expect(getVehicle).not.toHaveBeenCalledWith('v1');
	});

	test('an expense read that fails before the vehicles arrive shows the load error and offers no save', async () => {
		settingsLoaded();
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockImplementation(() => vehicles.promise);
		getExpense.mockRejectedValue(new ApiError('Internal server error', 500));
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getExpense).toHaveBeenCalled());
		vehicles.resolve([CAMRY]);

		const card = await screen.findByTestId('expense-load-error');
		expect(within(card).getByText("Couldn't load this expense")).toBeTruthy();
		saveUnavailable();
		expect(updateExpense).not.toHaveBeenCalled();
	});

	test('a vehicle read that fails shows the vehicles error and offers no save', async () => {
		settingsLoaded();
		getVehicles.mockRejectedValue(new ApiError('Internal server error', 500));
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await screen.findByTestId('vehicles-load-error');
		saveUnavailable();
		expect(updateExpense).not.toHaveBeenCalled();
	});

	test('an expense read that failed online opens the copy on this device once the device goes offline', async () => {
		settingsLoaded();
		rememberSeenExpenses([{ ...EXPENSE, amount: 55 }]);
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockImplementation(() => vehicles.promise);
		getExpense.mockRejectedValue(new TypeError('Failed to fetch'));
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getExpense).toHaveBeenCalled());
		await new Promise(resolve => setTimeout(resolve, 0));
		onlineStatus.current = false;
		vehicles.resolve([CAMRY]);

		await vi.waitFor(() => expect(amountField().value).toBe('55.00'));
		expect(screen.queryByTestId('expense-load-error')).toBeNull();
	});

	test('a settings read that fails online shows a load error, offers no save, and Retry opens the form', async () => {
		settingsNotLoaded();
		getSettings.mockRejectedValue(new ApiError('Internal server error', 500));
		getVehicles.mockResolvedValue([CAMRY]);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		const card = await screen.findByTestId('settings-load-error');
		expect(within(card).getByText("Couldn't load your settings")).toBeTruthy();
		saveUnavailable();
		expect(updateExpense).not.toHaveBeenCalled();

		getSettings.mockResolvedValue(LOADED_SETTINGS);
		await fireEvent.click(within(card).getByRole('button', { name: 'Retry' }));

		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
		expect(screen.queryByTestId('settings-load-error')).toBeNull();
	});

	test('a settings read that cannot reach the server keeps the fallback units, as before, so the form still opens offline', async () => {
		settingsNotLoaded();
		onlineStatus.current = false;
		getSettings.mockRejectedValue(new TypeError('Failed to fetch'));
		getVehicles.mockResolvedValue([CAMRY]);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
		expect(screen.queryByTestId('settings-load-error')).toBeNull();
	});

	test('an expense read that failed offline asks again once the connection is back before the vehicles arrive', async () => {
		settingsLoaded();
		onlineStatus.current = false;
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockImplementation(() => vehicles.promise);
		getExpense.mockRejectedValueOnce(
			new TypeError('NetworkError when attempting to fetch resource.')
		);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getExpense).toHaveBeenCalledTimes(1));
		await new Promise(resolve => setTimeout(resolve, 0));
		onlineStatus.current = true;
		vehicles.resolve([CAMRY]);

		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
		expect(getExpense).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('expense-load-error')).toBeNull();
	});

	test('a vehicle read that failed offline asks again once the connection is back before settings arrive', async () => {
		settingsNotLoaded();
		onlineStatus.current = false;
		getVehicles.mockRejectedValueOnce(
			new TypeError('NetworkError when attempting to fetch resource.')
		);
		getVehicles.mockResolvedValue([CAMRY]);
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getVehicles).toHaveBeenCalledTimes(1));
		await new Promise(resolve => setTimeout(resolve, 0));
		onlineStatus.current = true;
		pendingSettings.resolve(LOADED_SETTINGS);

		await vi.waitFor(() => expect(amountField().value).toBe('79.99'));
		expect(getVehicles).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('vehicles-load-error')).toBeNull();
	});
});
