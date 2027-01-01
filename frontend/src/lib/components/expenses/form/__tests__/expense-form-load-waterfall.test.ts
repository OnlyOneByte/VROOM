import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import type { Expense, UserSettings, Vehicle } from '#lib/types/index.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const { getSettings, getVehicles, getVehicle, getExpense, updateExpense } = vi.hoisted(() => ({
	getSettings: vi.fn<() => Promise<UserSettings>>(),
	getVehicles: vi.fn<() => Promise<Vehicle[]>>(),
	getVehicle: vi.fn<(id: string) => Promise<Vehicle>>(),
	getExpense: vi.fn<(id: string) => Promise<Expense | null>>(),
	updateExpense: vi.fn()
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
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotos: vi.fn(() => Promise.resolve({ data: [] })),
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

const LOADED_SETTINGS = { currencyUnit: 'USD' } as UserSettings;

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

let pendingSettings = deferred<UserSettings>();

beforeEach(() => {
	pendingSettings = deferred<UserSettings>();
	getSettings.mockImplementation(() => pendingSettings.promise);
	getVehicle.mockResolvedValue(CAMRY);
	getExpense.mockResolvedValue(EXPENSE);
});

afterEach(async () => {
	cleanup();
	pendingSettings.resolve(LOADED_SETTINGS);
	await settingsStore.load();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function settingsNotLoaded() {
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue(null);
}

function settingsLoaded() {
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue(LOADED_SETTINGS);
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

	test('an expense read that fails before the vehicles arrive shows the load error and saves nothing', async () => {
		settingsLoaded();
		const vehicles = deferred<Vehicle[]>();
		getVehicles.mockImplementation(() => vehicles.promise);
		getExpense.mockRejectedValue(new ApiError('Internal server error', 500));
		render(ExpenseForm, { props: { expenseId: 'e1' } });

		await vi.waitFor(() => expect(getExpense).toHaveBeenCalled());
		vehicles.resolve([CAMRY]);

		const card = await screen.findByTestId('expense-load-error');
		expect(within(card).getByText("Couldn't load this expense")).toBeTruthy();
		expect(updateExpense).not.toHaveBeenCalled();
	});
});
