import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { loadOfflineExpenses } from '#lib/utils/sync/expense-outbox.ts';
import type { UserSettings } from '#lib/types/index.ts';
import { markLocationsCleared } from '#lib/location/location-cleared.ts';
import { snapshot } from '$app/navigation';

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const VEHICLE = { id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 };
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() =>
			Promise.resolve([VEHICLE, { id: 'v2', make: 'Honda', model: 'Fit', year: 2018 }])
		),
		getVehicle: vi.fn(() => Promise.resolve(VEHICLE))
	}
}));

const EXISTING = {
	id: 'x1',
	canEdit: true,
	canDelete: true,
	canEditLocation: true,
	vehicleId: 'v1',
	userId: 'user-1',
	tags: [],
	category: 'misc',
	amount: 12,
	date: '2026-01-02T12:00:00.000Z',
	description: 'Car wash',
	latE6: 10_000_000,
	lngE6: 20_000_000,
	locPrecision: 'exact',
	createdAt: '2026-01-02T12:00:00.000Z',
	updatedAt: '2026-01-02T12:00:00.000Z'
};
const updateExpense = vi.fn(() => Promise.resolve(EXISTING));
const getExpense = vi.fn(() => Promise.resolve(EXISTING));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		createExpense: vi.fn(() => Promise.resolve({ id: 'e1' })),
		updateExpense,
		getExpense,
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotos: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotoThumbnailUrl: vi.fn(() => ''),
		uploadPhoto: vi.fn(),
		deletePhoto: vi.fn()
	}
}));

const places = vi.fn(() => Promise.resolve([] as unknown[]));
const NO_FINDER = { candidates: [], attribution: null, configured: false };
const reverse = vi.fn((_point: object, _options: object) => Promise.resolve(NO_FINDER));
vi.mock('#lib/services/location-api.ts', () => ({ locationApi: { places, reverse } }));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

const USER = {
	id: 'user-1',
	email: 'a@example.com',
	displayName: 'A',
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z'
};

const getCurrentPosition = vi.fn(
	(ok: (position: { coords: { latitude: number; longitude: number; accuracy: number } }) => void) =>
		ok({ coords: { latitude: 47.6062, longitude: -122.3321, accuracy: 9 } })
);

function withSettings(location: Partial<UserSettings>) {
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
		currencyUnit: 'USD',
		...location
	} as never);
}

async function renderCreate() {
	render(ExpenseForm, {
		props: { preselectedVehicleId: 'v1', preselectedCategory: 'misc', preselectedAmount: '42.50' }
	});
	await vi.waitFor(() => expect(screen.getByDisplayValue('42.50')).toBeTruthy());
}

beforeEach(() => {
	vi.clearAllMocks();
	getExpense.mockResolvedValue(EXISTING);
	places.mockResolvedValue([]);
	reverse.mockResolvedValue(NO_FINDER);
	window.localStorage.clear();
	authStore.setUser(USER);
	vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
});

afterEach(() => {
	vi.useRealTimers();
	cleanup();
	authStore.clearUser();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('expense form location chip', () => {
	test('is absent while location tags are off, and nothing is read', async () => {
		withSettings({ locationEnabled: false, locationAutoTag: true });
		await renderCreate();
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(screen.queryByRole('button', { name: 'Add location' })).toBeNull();
		expect(getCurrentPosition).not.toHaveBeenCalled();
	});

	test('a tapped point is saved with the queued expense', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await screen.findByText('Pinned location');
		expect(await screen.findByTestId('expense-location-provider-hint')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]).toMatchObject({
			latE6: 47_606_200,
			lngE6: -122_332_100,
			locPrecision: 'exact'
		});
	});

	test('picking one of your nearby places fills the place name', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		places.mockResolvedValue([{ label: 'Corner Fuel', distanceM: 12, uses: 2 }]);
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await fireEvent.click(await screen.findByRole('button', { name: /Corner Fuel/ }));
		expect(screen.getByRole('button', { name: /Corner Fuel/ })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]).toMatchObject({ location: 'Corner Fuel', latE6: 47_606_200 });
	});

	test('a fuel expense asks the place finder for fuel stations first', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		render(ExpenseForm, {
			props: { preselectedVehicleId: 'v1', preselectedCategory: 'fuel', preselectedAmount: '42.50' }
		});
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await vi.waitFor(() => expect(reverse).toHaveBeenCalled());
		expect(reverse.mock.calls.at(-1)?.[1]).toMatchObject({ prefer: 'fuel' });
	});

	test('auto-tag pins a new expense on open', async () => {
		withSettings({ locationEnabled: true, locationAutoTag: true, locationPrecision: 'approx' });
		await renderCreate();
		await screen.findByText('Pinned location');
		expect(getCurrentPosition).toHaveBeenCalledOnce();
		expect(screen.getByTestId('expense-location-point')).toHaveTextContent(
			'47.6100° N, 122.3300° W'
		);
	});

	test('editing without touching the chip leaves the point alone; removing it clears both', async () => {
		withSettings({ locationEnabled: true, locationAutoTag: true });
		render(ExpenseForm, { props: { expenseId: 'x1', returnTo: '/expenses' } });
		await screen.findByText('Pinned location');
		expect(getCurrentPosition).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(updateExpense).toHaveBeenCalledOnce());
		expect(updateExpense.mock.calls[0]).not.toBeUndefined();
		expect((updateExpense.mock.calls[0] as unknown[])[1]).not.toHaveProperty('latE6');

		cleanup();
		updateExpense.mockClear();
		render(ExpenseForm, { props: { expenseId: 'x1', returnTo: '/expenses' } });
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove location' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(updateExpense).toHaveBeenCalledOnce());
		expect((updateExpense.mock.calls[0] as unknown[])[1]).toMatchObject({
			latE6: null,
			lngE6: null
		});
	});

	test('an edit cannot be saved while its location is still being found, so the pin is not left out of the save', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		let answer = (): void => undefined;
		getCurrentPosition.mockImplementationOnce(ok => {
			answer = () => ok({ coords: { latitude: 47.6062, longitude: -122.3321, accuracy: 9 } });
		});
		getExpense.mockResolvedValue({ ...EXISTING, id: 'x5' });
		render(ExpenseForm, { props: { expenseId: 'x5', returnTo: '/expenses' } });
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove location' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		const save = screen.getByRole('button', { name: 'Save changes' });
		await vi.waitFor(() => expect(save).toBeDisabled());
		await fireEvent.submit(save.closest('form')!);
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(updateExpense).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: /cancel/i })).toBeEnabled();

		answer();
		await screen.findByText('Pinned location');
		await vi.waitFor(() => expect(save).toBeEnabled());
		await fireEvent.click(save);
		await vi.waitFor(() => expect(updateExpense).toHaveBeenCalledOnce());
		expect((updateExpense.mock.calls[0] as unknown[])[1]).toMatchObject({
			latE6: 47_606_200,
			lngE6: -122_332_100
		});
	});

	test('follows the server on who may change an existing entry’s location', async () => {
		withSettings({ locationEnabled: true });
		const { userId: _userId, ...shared } = EXISTING;
		getExpense.mockResolvedValue(shared as typeof EXISTING);
		render(ExpenseForm, { props: { expenseId: 'x1', returnTo: '/expenses' } });
		await screen.findByTestId('expense-location-chip');

		cleanup();
		getExpense.mockResolvedValue({
			...EXISTING,
			canEditLocation: false,
			updatedAt: '2026-01-03T12:00:00.000Z'
		});
		render(ExpenseForm, { props: { expenseId: 'x1', returnTo: '/expenses' } });
		await screen.findByRole('button', { name: 'Save changes' });
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(screen.queryByTestId('expense-location-chip')).toBeNull();
	});

	test('a point and place name picked before a delete are saved without them', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		places.mockResolvedValue([{ label: 'Corner Fuel', distanceM: 12, uses: 2 }]);
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await fireEvent.click(await screen.findByRole('button', { name: /Corner Fuel/ }));
		markLocationsCleared('user-1', true);
		await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		const saved = loadOfflineExpenses()[0];
		expect(saved).not.toHaveProperty('latE6');
		expect(saved?.location).toBeUndefined();
	});

	test('a delete without place names keeps the place name but not the point', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		places.mockResolvedValue([{ label: 'Corner Fuel', distanceM: 12, uses: 2 }]);
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await fireEvent.click(await screen.findByRole('button', { name: /Corner Fuel/ }));
		markLocationsCleared('user-1', false);
		await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]).toMatchObject({ location: 'Corner Fuel' });
		expect(loadOfflineExpenses()[0]).not.toHaveProperty('latE6');
	});

	test('an edit opened before a delete does not send a point picked in it', async () => {
		withSettings({ locationEnabled: true });
		getExpense.mockResolvedValue({ ...EXISTING, id: 'x3' });
		render(ExpenseForm, { props: { expenseId: 'x3', returnTo: '/expenses' } });
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove location' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await screen.findByText('Pinned location');
		markLocationsCleared('user-1', false);
		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(updateExpense).toHaveBeenCalledOnce());
		expect((updateExpense.mock.calls[0] as unknown[])[1]).not.toHaveProperty('latE6');
	});

	test('an edit opened before a delete with place names does not send its place name back', async () => {
		withSettings({ locationEnabled: true });
		getExpense.mockResolvedValue({
			...EXISTING,
			id: 'x2',
			location: 'Corner Fuel'
		} as typeof EXISTING);
		render(ExpenseForm, { props: { expenseId: 'x2', returnTo: '/expenses' } });
		await screen.findByTestId('expense-location-chip');
		markLocationsCleared('user-1', true);
		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(updateExpense).toHaveBeenCalledOnce());
		const sent = (updateExpense.mock.calls[0] as unknown[])[1] as { location?: string };
		expect(sent.location).toBeUndefined();
	});

	test('a draft restored after a delete is saved without the point it held', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await screen.findByText('Pinned location');
		const drafts = vi.mocked(snapshot).mock.calls.at(-1)?.[0];
		const key = drafts?.capture();
		cleanup();
		vi.setSystemTime(new Date('2026-03-01T10:00:01Z'));
		markLocationsCleared('user-1', false);
		vi.setSystemTime(new Date('2026-03-01T10:05:00Z'));
		render(ExpenseForm, { props: { preselectedVehicleId: 'v1', preselectedCategory: 'misc' } });
		vi.mocked(snapshot).mock.calls.at(-1)?.[0].restore(key);
		await vi.waitFor(() => expect(screen.getByDisplayValue('42.50')).toBeTruthy());
		await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]).not.toHaveProperty('latE6');
	});

	test('switching a pinned expense to a split says the pin won’t be saved', async () => {
		withSettings({ locationEnabled: true, locationPrecision: 'exact' });
		await renderCreate();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add location' }));
		await screen.findByText('Pinned location');
		await fireEvent.click(screen.getByRole('button', { name: 'Split cost across vehicles' }));
		expect(await screen.findByTestId('split-drops-location')).toHaveTextContent(
			"Split expenses don't keep a location, so your pin won't be saved."
		);
	});
});
