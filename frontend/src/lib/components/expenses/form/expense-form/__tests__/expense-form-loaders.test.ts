import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Expense } from '#lib/types/index.ts';
import { makeExpense, makeSplitGroup, makeVehicle } from './expense-form-fixtures';
import {
	ApiError,
	NETWORK_FAILURE_MESSAGE,
	NetworkError,
	SERVER_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

const { expenseApiMock, vehicleApiMock, addNotification, gotoDynamic } = vi.hoisted(() => ({
	expenseApiMock: {
		getExpense: vi.fn(),
		getSplitExpense: vi.fn(),
		getExpensesByVehicle: vi.fn()
	},
	vehicleApiMock: {
		getVehicles: vi.fn(),
		getVehicle: vi.fn()
	},
	addNotification: vi.fn(),
	gotoDynamic: vi.fn(() => Promise.resolve())
}));

vi.mock('#lib/services/expense-api.ts', () => ({ expenseApi: expenseApiMock }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: vehicleApiMock }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { addNotification } }));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic }));

const { ExpenseFormState } = await import('../expense-form-state.svelte');
const {
	applyPreselections,
	loadAllVehicleExpenses,
	loadExpense,
	loadLastFuelExpense,
	loadVehicle,
	loadVehicleContext,
	loadVehicles,
	offlineExpenseMessage
} = await import('../expense-form-loaders');
const OFFLINE_EXPENSE_MESSAGE = offlineExpenseMessage();
const { offlineChangeQueue, onlineStatus } = await import('#lib/stores/offline.svelte.ts');
const { rememberSeenExpenses } = await import('#lib/utils/sync/queued-changes.ts');

function createState(expenseId?: string) {
	return new ExpenseFormState({ expenseId, returnTo: '/expenses' }, !!expenseId);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('loadVehicles', () => {
	test('stores the vehicles and preselects the first one for a new expense', async () => {
		vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), makeVehicle('v2')]);
		const state = createState();
		await loadVehicles(state);
		expect(state.vehicles.map(v => v.id)).toEqual(['v1', 'v2']);
		expect(state.formData.vehicleId).toBe('v1');
	});

	test('keeps an already chosen vehicle', async () => {
		vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), makeVehicle('v2')]);
		const state = createState();
		state.formData.vehicleId = 'v2';
		await loadVehicles(state);
		expect(state.formData.vehicleId).toBe('v2');
	});

	test('does not preselect in edit mode', async () => {
		vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1')]);
		const state = createState('e1');
		await loadVehicles(state);
		expect(state.formData.vehicleId).toBe('');
	});

	test('leaves the vehicle empty when the user has no vehicles', async () => {
		vehicleApiMock.getVehicles.mockResolvedValue([]);
		const state = createState();
		await loadVehicles(state);
		expect(state.formData.vehicleId).toBe('');
	});

	test('swallows a load failure and keeps the vehicle list empty', async () => {
		vehicleApiMock.getVehicles.mockRejectedValue(new Error('offline'));
		const state = createState();
		await expect(loadVehicles(state)).resolves.toBeUndefined();
		expect(state.vehicles).toEqual([]);
	});

	describe('shared cars', () => {
		const shared = (id: string, permissions: string) =>
			makeVehicle(id, {
				sharedAccess: { level: 'driver', sharedBy: 'Sam' },
				rules: [[permissions, 'vehicle']]
			} as never);
		const driving = shared('v-drive', 'vehicle.expense.read,vehicle.expense.write');
		const viewing = shared('v-view', 'vehicle.expense.read');

		test('lists the shared cars this person may log on, after their own', async () => {
			vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), driving, viewing]);
			const state = createState();
			await loadVehicles(state);
			expect(vehicleApiMock.getVehicles).toHaveBeenCalledWith({ includeShared: true });
			expect(state.vehicles.map(v => v.id)).toEqual(['v1', 'v-drive']);
			expect(state.formData.vehicleId).toBe('v1');
		});

		test('splits only across their own cars, and not from a shared car', async () => {
			vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), makeVehicle('v2'), driving]);
			const state = createState();
			await loadVehicles(state);
			expect(state.ownedVehicles.map(v => v.id)).toEqual(['v1', 'v2']);
			expect(state.hasSplitVehicles).toBe(true);

			state.formData.vehicleId = 'v-drive';
			expect(state.hasSplitVehicles).toBe(false);
		});

		test('offline, lists the saved shared cars this person may log on', async () => {
			const storage = await import('#lib/utils/sync/expense-outbox.ts');
			const ownerCache = await import('#lib/utils/offline-owner.ts');
			storage.setOfflineQueueOwner('u-shared');
			ownerCache.cacheVehicles([makeVehicle('v1'), driving, viewing], 'u-shared');
			vehicleApiMock.getVehicles.mockRejectedValue(new NetworkError('offline'));
			onlineStatus.current = false;
			try {
				const state = createState();
				await loadVehicles(state);
				expect(state.vehicles.map(v => v.id)).toEqual(['v1', 'v-drive']);
				expect(state.vehiclesError).toBeNull();
			} finally {
				onlineStatus.current = true;
				storage.setOfflineQueueOwner(null);
			}
		});

		test('offers no split with one own car and a shared one', async () => {
			vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), driving]);
			const state = createState();
			await loadVehicles(state);
			expect(state.hasSplitVehicles).toBe(false);
		});

		test('editing a split keeps it splittable with a shared car listed; one expense stays single', async () => {
			vehicleApiMock.getVehicles.mockResolvedValue([makeVehicle('v1'), makeVehicle('v2'), driving]);
			const state = createState('e1');
			await loadVehicles(state);
			expect(state.hasSplitVehicles).toBe(false);

			state.isGroupEditMode = true;
			expect(state.hasSplitVehicles).toBe(true);
		});
	});
});

describe('applyPreselections', () => {
	test('copies every provided value into the form and parses tags', () => {
		const state = createState();
		applyPreselections(state, {
			vehicleId: 'v9',
			category: 'maintenance',
			amount: '19.99',
			description: 'Oil change',
			tags: 'oil,service'
		});
		expect(state.formData).toMatchObject({
			vehicleId: 'v9',
			category: 'maintenance',
			amount: '19.99',
			description: 'Oil change'
		});
		expect(state.formData.tags).toEqual(['oil', 'service']);
	});

	test('ignores null values', () => {
		const state = createState();
		applyPreselections(state, {
			vehicleId: null,
			category: null,
			amount: null,
			description: null,
			tags: null
		});
		expect(state.formData.vehicleId).toBe('');
		expect(state.formData.category).toBe('');
		expect(state.formData.tags).toEqual([]);
	});
});

describe('loadExpense — single expense', () => {
	test('populates every form field from the stored expense', async () => {
		const expense = makeExpense('e1', {
			vehicleId: 'v2',
			tags: ['fuel'],
			amount: 55.25,
			mileage: 12_345,
			volume: 10.5,
			charge: 3,
			fuelType: 'Regular',
			description: 'Fill up',
			location: 'Shell',
			missedFillup: true
		});
		expenseApiMock.getExpense.mockResolvedValue(expense);
		const state = createState('e1');
		await loadExpense(state);
		expect(state.originalExpense).toEqual(expense);
		expect(state.formData).toMatchObject({
			vehicleId: 'v2',
			tags: ['fuel'],
			category: 'fuel',
			amount: '55.25',
			mileage: '12345',
			volume: '10.5',
			charge: '3',
			fuelType: 'Regular',
			description: 'Fill up',
			location: 'Shell',
			missedFillup: true
		});
		expect(state.formData.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(state.isLoading).toBe(false);
	});

	test('defaults optional fields to empty values', async () => {
		const expense = makeExpense('e1', { tags: undefined as unknown as string[] });
		expenseApiMock.getExpense.mockResolvedValue(expense);
		const state = createState('e1');
		await loadExpense(state);
		expect(state.formData).toMatchObject({
			tags: [],
			mileage: '',
			volume: '',
			charge: '',
			fuelType: '',
			description: '',
			location: '',
			missedFillup: false
		});
	});

	test('a deleted expense (404) says it no longer exists and navigates back', async () => {
		expenseApiMock.getExpense.mockRejectedValue(new ApiError('Expense not found', 404));
		const state = createState('e404');
		await loadExpense(state);
		expect(addNotification).toHaveBeenCalledWith({
			type: 'error',
			message: 'That expense no longer exists.'
		});
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
		expect(state.expenseError).toBeNull();
		expect(state.isLoading).toBe(false);
	});

	test('a server failure stays on the page with only an inline error; a retry clears it', async () => {
		expenseApiMock.getExpense.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		const state = createState('e1');
		await loadExpense(state);
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.expenseError).toBe(SERVER_FAILURE_MESSAGE);
		expect(addNotification).not.toHaveBeenCalled();
		expect(state.isLoading).toBe(false);

		expenseApiMock.getExpense.mockResolvedValueOnce(makeExpense('e1', { vehicleId: 'v1' }));
		await loadExpense(state);
		expect(state.expenseError).toBeNull();
		expect(state.formData.vehicleId).toBe('v1');
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('a network failure stays on the page with an inline error', async () => {
		expenseApiMock.getExpense.mockRejectedValue(new NetworkError(new TypeError('fetch failed')));
		const state = createState('e1');
		await loadExpense(state);
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.expenseError).toBe(NETWORK_FAILURE_MESSAGE);
	});
});

describe('loadExpense — offline', () => {
	afterEach(() => {
		onlineStatus.current = true;
		offlineChangeQueue.current = [];
	});

	test('opens an expense seen in a list, with its queued edit applied', async () => {
		const seen = makeExpense('e-seen', { vehicleId: 'v1', amount: 10 });
		rememberSeenExpenses([seen]);
		offlineChangeQueue.current = [
			{
				kind: 'update',
				id: 'c1',
				serverId: 'e-seen',
				vehicleId: 'v1',
				changes: { amount: 25 },
				timestamp: 1
			}
		];
		onlineStatus.current = false;
		expenseApiMock.getExpense.mockRejectedValue(new NetworkError(new TypeError('offline')));
		const state = createState('e-seen');

		await loadExpense(state);

		expect(state.expenseError).toBeNull();
		expect(state.originalExpense?.amount).toBe(25);
		expect(state.formData.amount).toBe('25.00');
	});

	test('an expense opened online can be opened again offline', async () => {
		expenseApiMock.getExpense.mockResolvedValueOnce(makeExpense('e-direct', { amount: 10 }));
		await loadExpense(createState('e-direct'));
		onlineStatus.current = false;
		expenseApiMock.getExpense.mockRejectedValue(new NetworkError(new TypeError('offline')));
		const state = createState('e-direct');

		await loadExpense(state);

		expect(state.expenseError).toBeNull();
		expect(state.originalExpense?.id).toBe('e-direct');
	});

	test('an expense not on this device says it needs a connection', async () => {
		onlineStatus.current = false;
		expenseApiMock.getExpense.mockRejectedValue(new NetworkError(new TypeError('offline')));
		const state = createState('e-unknown');

		await loadExpense(state);

		expect(state.isLoading).toBe(false);
		expect(state.expenseNeedsConnection).toBe(true);
		expect(state.expenseError).toBe(OFFLINE_EXPENSE_MESSAGE);
	});
});

describe('loadExpense — split groups', () => {
	test('a regular split group enters group-edit mode with the split state applied', async () => {
		const siblings: Expense[] = [
			makeExpense('s1', {
				vehicleId: 'v1',
				amount: 30,
				groupId: 'g1',
				category: 'maintenance',
				tags: ['tires'],
				description: 'Tires'
			}),
			makeExpense('s2', { vehicleId: 'v2', amount: 70, groupId: 'g1' })
		];
		expenseApiMock.getExpense.mockResolvedValue(siblings[0]);
		expenseApiMock.getSplitExpense.mockResolvedValue(
			makeSplitGroup(siblings, { splitMethod: 'absolute' })
		);
		const state = createState('s1');
		await loadExpense(state);
		expect(expenseApiMock.getSplitExpense).toHaveBeenCalledWith('g1');
		expect(state.groupId).toBe('g1');
		expect(state.isGroupEditMode).toBe(true);
		expect(state.isSplit).toBe(true);
		expect(state.formData).toMatchObject({
			category: 'maintenance',
			amount: '100.00',
			tags: ['tires'],
			description: 'Tires'
		});
		expect(state.splitMethod).toBe('absolute');
		expect(state.selectedVehicleIds).toEqual(['v1', 'v2']);
		expect(state.splitAllocations).toEqual([
			{ vehicleId: 'v1', amount: 30 },
			{ vehicleId: 'v2', amount: 70 }
		]);
		expect(state.isLoading).toBe(false);
	});

	test('a split sibling without tags or description falls back to empty values', async () => {
		const first = makeExpense('s1', {
			groupId: 'g1',
			tags: undefined as unknown as string[],
			description: undefined
		});
		expenseApiMock.getExpense.mockResolvedValue(first);
		expenseApiMock.getSplitExpense.mockResolvedValue(makeSplitGroup([first]));
		const state = createState('s1');
		await loadExpense(state);
		expect(state.formData.tags).toEqual([]);
		expect(state.formData.description).toBe('');
		expect(state.isGroupEditMode).toBe(true);
	});

	test('an insurance-managed split loads read-only and does not enter group edit', async () => {
		const first = makeExpense('s1', {
			groupId: 'g1',
			category: 'financial',
			tags: ['insurance'],
			amount: 120,
			description: undefined
		});
		expenseApiMock.getExpense.mockResolvedValue(first);
		expenseApiMock.getSplitExpense.mockResolvedValue(makeSplitGroup([first], { groupTotal: 240 }));
		const state = createState('s1');
		await loadExpense(state);
		expect(state.isInsuranceManaged).toBe(true);
		expect(state.isGroupEditMode).toBe(false);
		expect(state.isSplit).toBe(false);
		expect(state.formData).toMatchObject({
			category: 'financial',
			amount: '240.00',
			tags: ['insurance'],
			description: ''
		});
		expect(state.isLoading).toBe(false);
	});

	test('an empty split group says it no longer exists and navigates back', async () => {
		expenseApiMock.getExpense.mockResolvedValue(makeExpense('s1', { groupId: 'g1' }));
		expenseApiMock.getSplitExpense.mockResolvedValue(makeSplitGroup([]));
		const state = createState('s1');
		await loadExpense(state);
		expect(addNotification).toHaveBeenCalledWith({
			type: 'error',
			message: 'That split expense no longer exists.'
		});
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
		expect(state.isGroupEditMode).toBe(false);
	});

	test('a deleted split group (404) navigates back', async () => {
		expenseApiMock.getExpense.mockResolvedValue(makeExpense('s1', { groupId: 'g1' }));
		expenseApiMock.getSplitExpense.mockRejectedValue(new ApiError('Not found', 404));
		const state = createState('s1');
		await loadExpense(state);
		expect(addNotification).toHaveBeenCalledWith({
			type: 'error',
			message: 'That split expense no longer exists.'
		});
		expect(gotoDynamic).toHaveBeenCalledTimes(1);
	});

	test('a split group server failure stays on the page with an inline error', async () => {
		expenseApiMock.getExpense.mockResolvedValue(makeExpense('s1', { groupId: 'g1' }));
		expenseApiMock.getSplitExpense.mockRejectedValue(new ApiError('Internal server error', 500));
		const state = createState('s1');
		await loadExpense(state);
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.expenseError).toBe(SERVER_FAILURE_MESSAGE);
		expect(state.isGroupEditMode).toBe(false);
		expect(state.isLoading).toBe(false);
	});
});

describe('vehicle context loaders', () => {
	test('loadVehicle stores the selected vehicle', async () => {
		vehicleApiMock.getVehicle.mockResolvedValue(makeVehicle('v1', { initialMileage: 100 }));
		const state = createState();
		state.formData.vehicleId = 'v1';
		await loadVehicle(state);
		expect(vehicleApiMock.getVehicle).toHaveBeenCalledWith('v1');
		expect(state.vehicle?.initialMileage).toBe(100);
	});

	test('loadVehicle swallows a failure', async () => {
		vehicleApiMock.getVehicle.mockRejectedValue(new Error('nope'));
		const state = createState();
		await loadVehicle(state);
		expect(state.vehicle).toBeNull();
	});

	test('loadLastFuelExpense skips the expense currently being edited', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [makeExpense('e1', { mileage: 200 }), makeExpense('e0', { mileage: 100 })]
		});
		const state = createState('e1');
		state.formData.vehicleId = 'v1';
		state.formData.date = '2026-12-01';
		await loadLastFuelExpense(state);
		expect(expenseApiMock.getExpensesByVehicle).toHaveBeenCalledWith('v1', {
			limit: 10,
			category: 'fuel',
			endDate: '2026-12-01'
		});
		expect(state.lastFuelExpense?.id).toBe('e0');
	});

	test("switching car drops the other car's previous fill-up straight away", async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValueOnce({
			data: [makeExpense('camry', { date: '2026-11-01T12:00:00.000Z', mileage: 45000 })]
		});
		const state = createState();
		state.formData.vehicleId = 'v1';
		state.formData.date = '2026-11-15';
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('camry');
		expenseApiMock.getExpensesByVehicle.mockReturnValueOnce(new Promise(() => {}));
		state.formData.vehicleId = 'v2';
		void loadLastFuelExpense(state);
		expect(state.lastFuelExpense).toBeNull();
	});

	test('loadLastFuelExpense picks the fill-up up to a back-dated form date, not the newest', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('newest', { date: '2026-11-25T12:00:00.000Z', mileage: 45900 }),
				makeExpense('before', { date: '2026-11-01T12:00:00.000Z', mileage: 45000 })
			]
		});
		const state = createState();
		state.formData.vehicleId = 'v1';
		state.formData.date = '2026-11-15';
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('before');
		expect(state.noEarlierFill).toBe(false);
		expect(state.lastFuelDate).toBe('2026-11-15');
	});

	test('a new fill-up counts one already logged on the same day as the previous one', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('morning', { date: '2026-12-05T08:00:00', mileage: 130300 }),
				makeExpense('yesterday', { date: '2026-12-04T12:00:00', mileage: 130000 })
			]
		});
		const state = createState();
		state.formData.vehicleId = 'v1';
		state.formData.date = '2026-12-05';
		await loadLastFuelExpense(state);
		expect(expenseApiMock.getExpensesByVehicle).toHaveBeenCalledWith('v1', {
			limit: 10,
			category: 'fuel',
			endDate: '2026-12-05'
		});
		expect(state.lastFuelExpense?.id).toBe('morning');
	});

	test('editing a same-day fill-up compares it with the others that day by odometer', async () => {
		const day = '2026-12-05T12:00:00';
		const morning = makeExpense('morning', { date: day, mileage: 130300 });
		const evening = makeExpense('evening', { date: day, mileage: 130650 });
		const yesterday = makeExpense('yesterday', { date: '2026-12-04T12:00:00', mileage: 130000 });
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({ data: [evening, morning, yesterday] });

		const editingEvening = createState('evening');
		editingEvening.originalExpense = evening;
		editingEvening.formData.date = '2026-12-05';
		await loadLastFuelExpense(editingEvening);
		expect(editingEvening.lastFuelExpense?.id).toBe('morning');

		const editingMorning = createState('morning');
		editingMorning.originalExpense = morning;
		editingMorning.formData.date = '2026-12-05';
		await loadLastFuelExpense(editingMorning);
		expect(editingMorning.lastFuelExpense?.id).toBe('yesterday');
	});

	test('loadLastFuelExpense breaks a same-day odometer tie by the later created entry', async () => {
		const date = '2026-11-10T12:00:00.000Z';
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('first', { date, mileage: 41000, createdAt: '2026-11-10T08:00:00.000Z' }),
				makeExpense('second', { date, mileage: 41000, createdAt: '2026-11-10T18:00:00.000Z' })
			]
		});
		const state = createState();
		state.formData.date = '2026-11-20';
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('second');
	});

	test('changing the date of a fill-up reloads the previous one, once per new date', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({ data: [] });
		const state = createState();
		state.formData.vehicleId = 'v1';
		state.formData.category = 'fuel';
		state.setDate('2026-11-15');
		expect(expenseApiMock.getExpensesByVehicle).not.toHaveBeenCalled();
		await loadLastFuelExpense(state);
		state.setDate('2026-11-15');
		state.setDate('2026-10-02');
		expect(expenseApiMock.getExpensesByVehicle).toHaveBeenCalledTimes(2);
		expect(expenseApiMock.getExpensesByVehicle).toHaveBeenLastCalledWith('v1', {
			limit: 10,
			category: 'fuel',
			endDate: '2026-10-02'
		});
	});

	test('a new date keeps the old figures but marks the previous fill-up as loading', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValueOnce({
			data: [makeExpense('old', { date: '2026-11-01T12:00:00.000Z', mileage: 45000 })]
		});
		const state = createState();
		state.formData.vehicleId = 'v1';
		state.formData.category = 'fuel';
		state.formData.date = '2026-11-15';
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('old');
		expect(state.previousFillLoading).toBe(false);
		let finish: (value: { data: Expense[] }) => void = () => {};
		expenseApiMock.getExpensesByVehicle.mockReturnValueOnce(new Promise(r => (finish = r)));
		state.setDate('2026-10-02');
		expect(state.previousFillLoading).toBe(true);
		expect(state.lastFuelExpense?.id).toBe('old');
		finish({ data: [] });
		await vi.waitFor(() => expect(state.previousFillLoading).toBe(false));
		expect(state.lastFuelExpense).toBeNull();
		expect(state.noEarlierFill).toBe(true);
	});

	test('loadLastFuelExpense marks that no earlier fill-up exists, but not after a failure', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({ data: [] });
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.noEarlierFill).toBe(true);
		expenseApiMock.getExpensesByVehicle.mockRejectedValue(new Error('x'));
		await loadLastFuelExpense(state);
		expect(state.noEarlierFill).toBe(false);
	});

	test('loadLastFuelExpense picks the highest odometer among same-day fill-ups, whatever the list order', async () => {
		const day = '2026-11-20T00:00:00.000Z';
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('zz-morning', { date: day, mileage: 41200 }),
				makeExpense('aa-evening', { date: day, mileage: 41480 }),
				makeExpense('older', { date: '2026-11-12T00:00:00.000Z', mileage: 40900 })
			]
		});
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('aa-evening');
	});

	test('loadLastFuelExpense keeps the newest date even when an older fill-up reads higher', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('newest', { date: '2026-11-21T00:00:00.000Z', mileage: 41480 }),
				makeExpense('typo', { date: '2026-11-12T00:00:00.000Z', mileage: 414800 })
			]
		});
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('newest');
	});

	test('loadLastFuelExpense keeps a newest fill-up with no odometer over an older one with a reading', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({
			data: [
				makeExpense('no-odometer', { date: '2026-11-21T00:00:00.000Z', mileage: undefined }),
				makeExpense('older', { date: '2026-11-10T00:00:00.000Z', mileage: 41000 })
			]
		});
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense?.id).toBe('no-odometer');
	});

	test('loadLastFuelExpense sets null when there is no prior fuel expense', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({ data: [] });
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense).toBeNull();
	});

	test('loadLastFuelExpense swallows a failure', async () => {
		expenseApiMock.getExpensesByVehicle.mockRejectedValue(new Error('x'));
		const state = createState();
		await loadLastFuelExpense(state);
		expect(state.lastFuelExpense).toBeNull();
	});

	test('loadAllVehicleExpenses stores up to 100 expenses', async () => {
		expenseApiMock.getExpensesByVehicle.mockResolvedValue({ data: [makeExpense('a')] });
		const state = createState();
		state.formData.vehicleId = 'v1';
		await loadAllVehicleExpenses(state);
		expect(expenseApiMock.getExpensesByVehicle).toHaveBeenCalledWith('v1', { limit: 100 });
		expect(state.allVehicleExpenses.map(e => e.id)).toEqual(['a']);
	});

	test('loadAllVehicleExpenses swallows a failure', async () => {
		expenseApiMock.getExpensesByVehicle.mockRejectedValue(new Error('x'));
		const state = createState();
		await loadAllVehicleExpenses(state);
		expect(state.allVehicleExpenses).toEqual([]);
	});

	test('loadVehicleContext loads the vehicle, last fuel expense and history', async () => {
		vehicleApiMock.getVehicle.mockResolvedValue(makeVehicle('v1'));
		expenseApiMock.getExpensesByVehicle
			.mockResolvedValueOnce({ data: [makeExpense('f1')] })
			.mockResolvedValueOnce({ data: [makeExpense('f1'), makeExpense('m1')] });
		const state = createState();
		state.formData.vehicleId = 'v1';
		await loadVehicleContext(state);
		expect(state.vehicle?.id).toBe('v1');
		expect(state.lastFuelExpense?.id).toBe('f1');
		expect(state.allVehicleExpenses).toHaveLength(2);
	});

	test('a new expense for a deleted vehicle clears the vehicle and says so, with no Retry', async () => {
		vehicleApiMock.getVehicle.mockRejectedValue(new ApiError('Vehicle not found.', 404));
		expenseApiMock.getExpensesByVehicle.mockRejectedValue(new ApiError('Vehicle not found.', 404));
		const state = createState();
		state.formData.vehicleId = 'gone';
		await loadVehicleContext(state);
		expect(state.formData.vehicleId).toBe('');
		expect(state.vehicleError).toBeNull();
		expect(addNotification).toHaveBeenCalledWith({
			type: 'error',
			message: 'That vehicle no longer exists. Pick another one.'
		});
	});
});
