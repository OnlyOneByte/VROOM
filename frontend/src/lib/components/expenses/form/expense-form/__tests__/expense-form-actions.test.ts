import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError, NetworkError, RequestTimeoutError } from '#lib/utils/error-handling.ts';
import {
	queuedPhotosFullMessage,
	unqueuedAfterSessionEndMessage,
	unqueuedSaveMessage
} from '../expense-submit-outcome';
import { makeExpense, makeSplitGroup, makeVehicle } from './expense-form-fixtures';

const { expenseApiMock, addNotification, gotoDynamic, addOfflineExpense, online, syncSoon } =
	vi.hoisted(() => ({
		expenseApiMock: {
			createExpense: vi.fn(),
			updateExpense: vi.fn(),
			deleteExpense: vi.fn(),
			uploadPhoto: vi.fn(),
			createSplitExpense: vi.fn(),
			updateSplitExpense: vi.fn(),
			deleteSplitExpense: vi.fn()
		},
		addNotification: vi.fn(),
		gotoDynamic: vi.fn(() => Promise.resolve()),
		addOfflineExpense: vi.fn(() => true),
		online: { current: true },
		syncSoon: vi.fn()
	}));

vi.mock('#lib/services/expense-api.ts', () => ({ expenseApi: expenseApiMock }));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification, dismissToast: vi.fn() }
}));
const gotoWithQuery = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic, gotoWithQuery }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const { listReminders, vehicleStats } = vi.hoisted(() => ({
	listReminders: vi.fn(async (): Promise<unknown[]> => []),
	vehicleStats: vi.fn(async (): Promise<unknown> => ({}))
}));
vi.mock('#lib/services/reminder-api.ts', () => ({ reminderApi: { list: listReminders } }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicleStats: vehicleStats } }));
const auth = vi.hoisted(() => ({ user: null as { id?: string; demo?: boolean } | null }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth, onSignOut: vi.fn() }));
const scheduleDelete = vi.hoisted(() => vi.fn());
vi.mock('#lib/utils/pending-deletes.svelte.ts', () => ({ scheduleDelete, UNDO_WINDOW_MS: 5000 }));
const { loadOfflineExpenses, removeOfflineExpense, syncState } = vi.hoisted(() => ({
	loadOfflineExpenses: vi.fn((): Array<Record<string, unknown>> => []),
	removeOfflineExpense: vi.fn(),
	syncState: { current: 'idle' }
}));
const queueExpenseEdit = vi.hoisted(() =>
	vi.fn(async (_target: unknown, _changes: object, _owner?: string | null) => true)
);
const clearQueuedLocations = vi.hoisted(() => vi.fn(async (_labels: boolean) => true));
const queue = vi.hoisted(() => ({ owner: 'alice' as string | null }));
const hasRoomForQueuedPhotos = vi.hoisted(() => vi.fn(async (_photos: File[]) => true));
const shrinkPhotos = vi.hoisted(() =>
	vi.fn(async (files: File[]) => files.map(file => new File(['x'], `small-${file.name}`)))
);
const keepDeviceDataOnce = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('#lib/utils/shrink-photo.ts', () => ({ shrinkPhotos }));
vi.mock('#lib/utils/device-storage.ts', () => ({ keepDeviceDataOnce }));
vi.mock('#lib/utils/sync/expense-outbox.ts', () => ({
	queueExpenseEdit,
	clearQueuedLocations,
	addOfflineExpense,
	loadOfflineExpenses,
	removeOfflineExpense
}));
vi.mock('#lib/utils/offline-owner.ts', () => ({ currentOfflineQueueOwner: () => queue.owner }));
vi.mock('#lib/utils/sync/outbox-photos.ts', () => ({ hasRoomForQueuedPhotos }));
vi.mock('#lib/stores/offline.svelte.ts', () => ({ onlineStatus: online, syncState }));
vi.mock('#lib/utils/sync/sync-manager.ts', () => ({
	syncManager: { syncSoon, requestAutoSync: vi.fn() }
}));

const { ExpenseFormState } = await import('../expense-form-state.svelte');
const {
	submitExpense,
	deleteExpense,
	offlineEditNeedsConnection,
	offlineEditNotSaved,
	offlineEditQueued
} = await import('../expense-form-actions');
const { resetPendingEdits } = await import('#lib/utils/pending-edits.svelte.ts');
const { syncManager } = await import('#lib/utils/sync/sync-manager.ts');
const { markLocationsCleared } = await import('#lib/location/location-cleared.ts');
const OFFLINE_EDIT_NEEDS_CONNECTION = offlineEditNeedsConnection();
const OFFLINE_EDIT_NOT_SAVED = offlineEditNotSaved();
const OFFLINE_EDIT_QUEUED = offlineEditQueued();
const QUEUED_PHOTOS_FULL_MESSAGE = queuedPhotosFullMessage();
const UNQUEUED_AFTER_SESSION_END_MESSAGE = unqueuedAfterSessionEndMessage();
const UNQUEUED_SAVE_MESSAGE = unqueuedSaveMessage();

function createState(expenseId?: string) {
	const state = new ExpenseFormState({ expenseId, returnTo: '/expenses' }, false);
	state.formData.vehicleId = 'v1';
	state.formData.category = 'maintenance';
	state.formData.amount = '120.50';
	state.formData.date = '2025-03-10';
	state.formData.description = 'Brakes';
	return state;
}

function notified(type: string, message: string) {
	expect(addNotification).toHaveBeenCalledWith({ type, message });
}

function savedWithUndo(message: string) {
	expect(addNotification).toHaveBeenCalledWith(
		expect.objectContaining({
			type: 'success',
			message,
			action: expect.objectContaining({ label: 'Undo' })
		})
	);
}

async function pressUndo(): Promise<void> {
	const toast = addNotification.mock.calls
		.map(([n]) => n as { action?: { label: string; onClick: () => void } })
		.find(n => n.action?.label === 'Undo');
	toast?.action?.onClick();
	await vi.waitFor(() =>
		expect(
			scheduleDelete.mock.calls.length + removeOfflineExpense.mock.calls.length
		).toBeGreaterThan(0)
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	online.current = true;
	queue.owner = 'alice';
	addOfflineExpense.mockReturnValue(true);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('submitExpense — validation', () => {
	test('an invalid form marks every field touched and makes no request', async () => {
		const state = createState();
		state.formData.amount = '';
		await submitExpense(state);
		expect(state.errors['amount']).toBe('Amount must be greater than 0');
		expect(Object.keys(state.touched)).toEqual(Object.keys(state.formData));
		expect(Object.values(state.touched).every(Boolean)).toBe(true);
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		expect(state.isSubmitting).toBe(false);
	});

	function filledFillUp() {
		const state = createState();
		state.formData.category = 'fuel';
		state.formData.volume = '10';
		state.formData.mileage = '900';
		return state;
	}

	test('a filled-in fill-up for a vehicle whose details failed to load makes no request', async () => {
		const state = filledFillUp();
		state.vehicleError = 'offline';
		await submitExpense(state);
		expect(state.errors['vehicleDetails']).toBeDefined();
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		expect(addOfflineExpense).not.toHaveBeenCalled();
	});

	test('once the vehicle loads, a reading below an earlier fill-up is rejected', async () => {
		const state = filledFillUp();
		state.vehicle = makeVehicle('v1');
		state.allVehicleExpenses = [makeExpense('old', { date: '2025-03-01', mileage: 1000 })];
		await submitExpense(state);
		expect(state.errors['mileage']).toContain('greater than 1,000');
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
	});
});

describe('submitExpense — online create goes through the queue', () => {
	test('queues the expense with its photos, says it was added, syncs at once and returns without waiting for the server', async () => {
		const state = createState();
		const photo = new File(['x'], 'receipt.jpg', { type: 'image/jpeg' });
		state.pendingFiles = [photo];
		await submitExpense(state);
		expect(addOfflineExpense).toHaveBeenCalledWith(
			expect.objectContaining({
				vehicleId: 'v1',
				category: 'maintenance',
				amount: 120.5,
				description: 'Brakes'
			}),
			[photo],
			expect.any(String),
			'alice'
		);
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		savedWithUndo('Saved $120.50');
		await vi.waitFor(() => expect(syncSoon).toHaveBeenCalledOnce());
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
		expect(state.submitError).toBeNull();
	});

	test('a logged service offers Remind me next time, which opens New reminder filled in', async () => {
		const state = createState();
		state.formData.description = 'Oil change';
		state.formData.mileage = '46200';
		await submitExpense(state);

		const toast = addNotification.mock.calls
			.map(([n]) => n as { secondaryAction?: { label: string; onClick: () => void } })
			.find(n => n.secondaryAction);
		expect(toast?.secondaryAction?.label).toBe('Remind me next time');
		toast?.secondaryAction?.onClick();
		expect(gotoWithQuery).toHaveBeenCalledWith('/reminders/new', {
			vehicleId: 'v1',
			name: 'Oil change',
			everyMonths: '6',
			start: '2025-09-10',
			everyDistance: '5000',
			lastOdometer: '46200'
		});
	});

	function remindAction() {
		return addNotification.mock.calls
			.map(([n]) => n as { secondaryAction?: { label: string; onClick: () => void } })
			.find(n => n.secondaryAction)?.secondaryAction;
	}

	test('no offer when the car already has a reminder with that name, whatever its case', async () => {
		listReminders.mockResolvedValueOnce([
			{ reminder: { name: ' oil   CHANGE ' }, vehicleIds: ['v1'] }
		] as never);
		const state = createState();
		state.formData.description = 'Oil change';
		await submitExpense(state);

		expect(listReminders).toHaveBeenCalledWith({ vehicleId: 'v1', isActive: true });
		savedWithUndo('Saved $120.50');
		expect(remindAction()).toBeUndefined();
	});

	test('a lookup that never answers holds back neither the save nor, past the cap, the toast', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			listReminders.mockImplementationOnce(() => new Promise(() => {}));
			const state = createState();
			state.formData.description = 'Oil change';
			const saving = submitExpense(state);

			await vi.waitFor(() => expect(gotoDynamic).toHaveBeenCalledWith('/expenses'));
			expect(syncSoon).toHaveBeenCalled();
			expect(addOfflineExpense).toHaveBeenCalled();
			expect(remindAction()).toBeUndefined();

			await vi.advanceTimersByTimeAsync(1500);
			await saving;
			expect(remindAction()?.label).toBe('Remind me next time');
		} finally {
			vi.useRealTimers();
		}
	});

	test('when the queue is unavailable, a direct save also leaves before the lookup answers', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			addOfflineExpense.mockReturnValue(false);
			expenseApiMock.createExpense.mockResolvedValue(makeExpense('new', { vehicleId: 'v1' }));
			listReminders.mockImplementationOnce(() => new Promise(() => {}));
			const state = createState();
			state.formData.description = 'Oil change';
			const saving = submitExpense(state);

			await vi.waitFor(() => expect(gotoDynamic).toHaveBeenCalledWith('/expenses'));
			expect(expenseApiMock.createExpense).toHaveBeenCalled();
			expect(remindAction()).toBeUndefined();

			await vi.advanceTimersByTimeAsync(1500);
			await saving;
			expect(remindAction()?.label).toBe('Remind me next time');
		} finally {
			vi.useRealTimers();
		}
	});

	test('a reminders lookup that fails still offers the reminder', async () => {
		listReminders.mockRejectedValueOnce(new Error('offline'));
		const state = createState();
		state.formData.description = 'Oil change';
		await submitExpense(state);

		expect(remindAction()?.label).toBe('Remind me next time');
	});

	test('without a reading on the expense, the distance counts from the car’s latest odometer', async () => {
		vehicleStats.mockResolvedValueOnce({
			currentOdometer: 47100,
			currentMileage: 47000
		} as never);
		const state = createState();
		state.formData.description = 'Oil change';
		await submitExpense(state);

		remindAction()?.onClick();
		await vi.waitFor(() => expect(gotoWithQuery).toHaveBeenCalled());
		expect(vehicleStats).toHaveBeenCalledWith('v1', 'all');
		expect(gotoWithQuery).toHaveBeenCalledWith(
			'/reminders/new',
			expect.objectContaining({ everyDistance: '5000', lastOdometer: '47100' })
		);
	});

	test('without any known reading, the reminder falls back to time only', async () => {
		vehicleStats.mockRejectedValueOnce(new Error('offline'));
		const state = createState();
		state.formData.description = 'Oil change';
		await submitExpense(state);

		remindAction()?.onClick();
		await vi.waitFor(() => expect(gotoWithQuery).toHaveBeenCalled());
		const [, params] = gotoWithQuery.mock.calls[0] as unknown as [string, Record<string, string>];
		expect(params).toMatchObject({ everyMonths: '6' });
		expect(params).not.toHaveProperty('everyDistance');
	});

	test('a fill-up gets no reminder offer', async () => {
		const state = createState();
		state.formData.category = 'fuel';
		state.formData.volume = '10';
		state.formData.mileage = '900';
		await submitExpense(state);

		savedWithUndo('Saved $120.50');
		expect(
			addNotification.mock.calls.some(([n]) => (n as { secondaryAction?: unknown }).secondaryAction)
		).toBe(false);
	});

	test('the saved toast names the vehicle and, for a fill-up, the economy since the last one', async () => {
		const state = createState();
		state.vehicles = [makeVehicle('v1', { nickname: 'Daily Driver' })];
		state.formData.category = 'fuel';
		state.formData.volume = '10';
		state.formData.mileage = '1300';
		state.showMpgCalculation = true;
		state.calculatedMpg = 31.08;
		await submitExpense(state);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				message: 'Saved $120.50 for Daily Driver',
				description: '31.1 mi/gal since last fill-up'
			})
		);
	});

	test('Undo before the entry syncs takes it out of the queue without a request', async () => {
		const state = createState();
		await submitExpense(state);
		const clientId = (addOfflineExpense.mock.calls[0] as unknown[] | undefined)?.[2];
		loadOfflineExpenses.mockReturnValue([{ id: 'offline_1', clientId, synced: false }]);
		await pressUndo();
		expect(removeOfflineExpense).toHaveBeenCalledWith('offline_1');
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		expect(scheduleDelete).not.toHaveBeenCalled();
	});

	test('Undo after the entry synced finds the saved expense by its client id and deletes it with Undo', async () => {
		const state = createState();
		await submitExpense(state);
		const clientId = (addOfflineExpense.mock.calls[0] as unknown[] | undefined)?.[2];
		const saved = makeExpense('server-1');
		expenseApiMock.createExpense.mockResolvedValue(saved);
		loadOfflineExpenses.mockReturnValue([]);
		await pressUndo();
		expect(expenseApiMock.createExpense).toHaveBeenCalledWith(
			expect.objectContaining({ vehicleId: 'v1' }),
			clientId
		);
		expect(scheduleDelete).toHaveBeenCalledWith(saved, undefined, undefined);
	});
});

describe('submitExpense — online create when the queue cannot be stored', () => {
	beforeEach(() => {
		addOfflineExpense.mockReturnValueOnce(false);
	});

	test('creates the expense, notifies success and navigates back', async () => {
		expenseApiMock.createExpense.mockResolvedValue(makeExpense('new-1'));
		const state = createState();
		await submitExpense(state);
		expect(expenseApiMock.createExpense).toHaveBeenCalledWith(
			expect.objectContaining({
				vehicleId: 'v1',
				category: 'maintenance',
				amount: 120.5,
				description: 'Brakes',
				currency: 'USD'
			}),
			expect.any(String)
		);
		savedWithUndo('Saved $120.50');
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
		expect(state.isSubmitting).toBe(false);
		expect(state.submitError).toBeNull();
	});

	test('Undo deletes the created expense through the delete Undo window', async () => {
		const created = makeExpense('new-5');
		expenseApiMock.createExpense.mockResolvedValue(created);
		await submitExpense(createState());
		await pressUndo();
		expect(scheduleDelete).toHaveBeenCalledWith(created, undefined, undefined);
	});

	test('uploads pending photos against the created expense and clears them', async () => {
		expenseApiMock.createExpense.mockResolvedValue(makeExpense('new-2'));
		expenseApiMock.uploadPhoto.mockResolvedValue({});
		const state = createState();
		const file = new File(['x'], 'receipt.jpg', { type: 'image/jpeg' });
		state.pendingFiles = [file];
		await submitExpense(state);
		expect(expenseApiMock.uploadPhoto).toHaveBeenCalledWith('expense', 'new-2', file);
		expect(state.pendingFiles).toEqual([]);
		expect(addNotification).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
	});

	test('warns with a singular message when one photo upload fails', async () => {
		expenseApiMock.createExpense.mockResolvedValue(makeExpense('new-3'));
		expenseApiMock.uploadPhoto.mockRejectedValueOnce(new Error('too big')).mockResolvedValue({});
		const state = createState();
		state.pendingFiles = [new File(['a'], 'a.jpg'), new File(['b'], 'b.jpg')];
		await submitExpense(state);
		notified('warning', '1 photo failed to upload. You can re-upload in edit mode.');
		savedWithUndo('Saved $120.50');
	});

	test('warns with a plural message when several photo uploads fail', async () => {
		expenseApiMock.createExpense.mockResolvedValue(makeExpense('new-4'));
		expenseApiMock.uploadPhoto.mockRejectedValue(new Error('down'));
		const state = createState();
		state.pendingFiles = [new File(['a'], 'a.jpg'), new File(['b'], 'b.jpg')];
		await submitExpense(state);
		notified('warning', '2 photos failed to upload. You can re-upload in edit mode.');
	});
});

describe('submitExpense — edit modes', () => {
	test('edit mode updates the existing expense', async () => {
		expenseApiMock.updateExpense.mockResolvedValue(makeExpense('e1'));
		const state = createState('e1');
		await submitExpense(state);
		expect(expenseApiMock.updateExpense).toHaveBeenCalledWith(
			'e1',
			expect.objectContaining({ amount: 120.5 })
		);
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		notified('success', 'Expense updated successfully');
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
	});

	test('group edit mode updates the split with the configured allocations', async () => {
		expenseApiMock.updateSplitExpense.mockResolvedValue(makeSplitGroup([]));
		const state = createState('e1');
		state.isGroupEditMode = true;
		state.groupId = 'g1';
		state.splitMethod = 'absolute';
		state.selectedVehicleIds = ['v1', 'v2'];
		state.splitAllocations = [
			{ vehicleId: 'v1', amount: 20.5 },
			{ vehicleId: 'v2', amount: 100 }
		];
		await submitExpense(state);
		expect(expenseApiMock.updateSplitExpense).toHaveBeenCalledWith('g1', {
			splitConfig: {
				method: 'absolute',
				allocations: [
					{ vehicleId: 'v1', amount: 20.5 },
					{ vehicleId: 'v2', amount: 100 }
				]
			},
			totalAmount: 120.5
		});
		expect(expenseApiMock.updateExpense).not.toHaveBeenCalled();
		notified('success', 'Split expense updated successfully');
	});

	test('an edit failure is never queued offline and shows the server message', async () => {
		expenseApiMock.updateExpense.mockRejectedValue(new ApiError('Mileage conflict', 409));
		const state = createState('e1');
		await submitExpense(state);
		expect(addOfflineExpense).not.toHaveBeenCalled();
		expect(state.submitError).toBe("Couldn't save this expense. Mileage conflict.");
		expect(addNotification).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.isSubmitting).toBe(false);
	});

	test('an edit failure from an expired session asks the user to sign in', async () => {
		expenseApiMock.updateExpense.mockRejectedValue(
			new ApiError('Unauthorized', 401, undefined, 'AuthenticationError')
		);
		const state = createState('e1');
		await submitExpense(state);
		expect(state.submitError).toBe(
			"Couldn't save this expense. Your session has ended. Sign in again to continue."
		);
		expect(addOfflineExpense).not.toHaveBeenCalled();
	});
});

describe('submitExpense — editing offline', () => {
	function offlineEdit() {
		online.current = false;
		const state = createState('e1');
		state.originalExpense = {
			...makeExpense('e1'),
			vehicleId: 'v1',
			category: 'maintenance',
			amount: 99,
			date: '2025-03-10T12:00:00.000Z',
			description: 'Brakes',
			updatedAt: '2025-03-10T12:00:00.000Z'
		};
		state.paidByDriverId = null;
		return state;
	}

	afterEach(() => {
		online.current = true;
	});

	test('queues only the changed fields against the version on screen and goes back', async () => {
		const state = offlineEdit();
		await submitExpense(state);

		expect(expenseApiMock.updateExpense).not.toHaveBeenCalled();
		expect(queueExpenseEdit).toHaveBeenCalledExactlyOnceWith(
			{ serverId: 'e1', vehicleId: 'v1', updatedAt: '2025-03-10T12:00:00.000Z' },
			expect.objectContaining({ amount: 120.5 }),
			'alice'
		);
		const [, queued] = queueExpenseEdit.mock.calls[0] as unknown as [unknown, object];
		expect(Object.keys(queued)).not.toContain('description');
		notified('info', OFFLINE_EDIT_QUEUED);
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
	});

	test('an edit that cannot be stored keeps the user on the form', async () => {
		queueExpenseEdit.mockResolvedValueOnce(false);
		const state = offlineEdit();
		await submitExpense(state);

		expect(state.submitError).toBe(OFFLINE_EDIT_NOT_SAVED);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('changing who paid needs a connection', async () => {
		const state = offlineEdit();
		state.paidByDriverId = 'driver-2';
		await submitExpense(state);

		expect(queueExpenseEdit).not.toHaveBeenCalled();
		expect(state.submitError).toBe(OFFLINE_EDIT_NEEDS_CONNECTION);
	});
});

describe('submitExpense — editing online', () => {
	const NOT_SAVED = "Your changes to the expense weren't saved";

	function onlineEdit() {
		const state = createState('e1');
		state.originalExpense = {
			...makeExpense('e1'),
			vehicleId: 'v1',
			category: 'maintenance',
			amount: 99,
			date: '2025-03-10T12:00:00.000Z',
			description: 'Brakes',
			updatedAt: '2025-03-10T12:00:00.000Z'
		};
		state.paidByDriverId = null;
		return state;
	}

	function successToasts() {
		return addNotification.mock.calls.filter(([n]) => (n as { type: string }).type === 'success');
	}

	beforeEach(() => {
		resetPendingEdits();
	});

	test('the saved toast and the return to the list wait for the PUT to succeed, with Save pending meanwhile', async () => {
		let answer: (saved: unknown) => void = () => undefined;
		expenseApiMock.updateExpense.mockReturnValueOnce(
			new Promise(resolve => {
				answer = resolve;
			})
		);
		const state = onlineEdit();
		const submitting = submitExpense(state);

		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1));
		expect(state.isSubmitting).toBe(true);
		expect(successToasts()).toEqual([]);
		expect(gotoDynamic).not.toHaveBeenCalled();

		answer({ ...state.originalExpense, amount: 120.5, updatedAt: '2025-03-11T12:00:00.000Z' });
		await submitting;

		savedWithUndo('Saved $120.50');
		expect(gotoDynamic).toHaveBeenCalledExactlyOnceWith('/expenses');
		expect(state.isSubmitting).toBe(false);
		expect(queueExpenseEdit).not.toHaveBeenCalled();
	});

	test('Undo on the saved toast sends the old values back', async () => {
		expenseApiMock.updateExpense.mockResolvedValue({
			...makeExpense('e1'),
			updatedAt: '2025-03-11T12:00:00.000Z'
		});
		await submitExpense(onlineEdit());

		const toast = addNotification.mock.calls
			.map(([n]) => n as { action?: { label: string; onClick: () => void } })
			.find(n => n.action?.label === 'Undo');
		toast?.action?.onClick();

		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(2));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 99 }),
			expect.objectContaining({ expectedUpdatedAt: '2025-03-11T12:00:00.000Z' })
		);
	});

	test.each([
		['a network failure', new NetworkError(new TypeError('Failed to fetch'))],
		['a save that times out', new RequestTimeoutError()]
	])(
		'%s keeps the edit on the device against the version on screen and goes back',
		async (_name, failure) => {
			expenseApiMock.updateExpense.mockRejectedValueOnce(failure);
			const state = onlineEdit();
			await submitExpense(state);

			expect(queueExpenseEdit).toHaveBeenCalledExactlyOnceWith(
				{ serverId: 'e1', vehicleId: 'v1', updatedAt: '2025-03-10T12:00:00.000Z' },
				expect.objectContaining({ amount: 120.5 }),
				'alice'
			);
			notified('info', OFFLINE_EDIT_QUEUED);
			expect(syncManager.requestAutoSync).toHaveBeenCalledTimes(1);
			expect(successToasts()).toEqual([]);
			expect(addNotification).not.toHaveBeenCalledWith(
				expect.objectContaining({ message: NOT_SAVED })
			);
			expect(gotoDynamic).toHaveBeenCalledExactlyOnceWith('/expenses');
			expect(state.submitError).toBeNull();
		}
	);

	test('a network failure the device cannot store keeps the user on the form', async () => {
		expenseApiMock.updateExpense.mockRejectedValueOnce(new NetworkError(new TypeError('offline')));
		queueExpenseEdit.mockResolvedValueOnce(false);
		const state = onlineEdit();
		await submitExpense(state);

		expect(state.submitError).toBe(OFFLINE_EDIT_NOT_SAVED);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('a network failure on a change of who paid is not queued and keeps the user on the form', async () => {
		expenseApiMock.updateExpense.mockRejectedValueOnce(new NetworkError(new TypeError('offline')));
		const state = onlineEdit();
		state.paidByDriverId = 'driver-2';
		await submitExpense(state);

		expect(queueExpenseEdit).not.toHaveBeenCalled();
		expect(state.submitError).toBe(OFFLINE_EDIT_NEEDS_CONNECTION);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test.each([
		['a 4xx refusal', new ApiError('Amount is too large', 400), 'Amount is too large.'],
		[
			'a 5xx error',
			new ApiError('Database unavailable', 503),
			'Something went wrong on our side. Try again in a moment.'
		]
	])('%s shows the error toast and stays on the form', async (_name, failure, reason) => {
		expenseApiMock.updateExpense.mockRejectedValueOnce(failure);
		const state = onlineEdit();
		await submitExpense(state);

		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: NOT_SAVED, description: reason })
		);
		expect(state.submitError).toBe(`Couldn't save this expense. ${reason}`);
		expect(successToasts()).toEqual([]);
		expect(queueExpenseEdit).not.toHaveBeenCalled();
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.isSubmitting).toBe(false);
	});

	describe('after a failed PUT', () => {
		function withNewPoint(state: ReturnType<typeof onlineEdit>) {
			state.formData.point = { latE6: 51_500_000, lngE6: -120_000, accuracyM: 5 };
			state.formData.pointPrecision = 'exact';
			state.formData.pointEdited = true;
			state.formData.location = 'Main St';
			return state;
		}

		function holdPut() {
			let fail: (error: unknown) => void = () => undefined;
			expenseApiMock.updateExpense.mockReturnValueOnce(
				new Promise((_resolve, reject) => {
					fail = reject;
				})
			);
			return (error: unknown = new NetworkError(new TypeError('Failed to fetch'))) => fail(error);
		}

		function holdOutboxWrite() {
			let store: (stored: boolean) => void = () => undefined;
			queueExpenseEdit.mockReturnValueOnce(
				new Promise(resolve => {
					store = resolve;
				})
			);
			return (stored: boolean) => store(stored);
		}

		function queuedChanges(): Record<string, unknown> {
			return (queueExpenseEdit.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];
		}

		beforeEach(() => {
			localStorage.clear();
			auth.user = { id: 'alice' };
		});

		afterEach(() => {
			auth.user = null;
			localStorage.clear();
		});

		test('a network failure is acknowledged only once the device has stored the edit', async () => {
			expenseApiMock.updateExpense.mockRejectedValueOnce(
				new NetworkError(new TypeError('offline'))
			);
			const store = holdOutboxWrite();
			const state = onlineEdit();
			const submitting = submitExpense(state);

			await vi.waitFor(() => expect(queueExpenseEdit).toHaveBeenCalledTimes(1));
			expect(addNotification).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
			expect(state.isSubmitting).toBe(true);

			store(true);
			await submitting;
			notified('info', OFFLINE_EDIT_QUEUED);
			expect(gotoDynamic).toHaveBeenCalledExactlyOnceWith('/expenses');
		});

		test.each([
			['the user signed out', null],
			['another account signed in', 'bob']
		])(
			'when %s while the PUT was out, the edit is stored for no one and the form does nothing more',
			async (_name, nextOwner) => {
				const fail = holdPut();
				const state = onlineEdit();
				const submitting = submitExpense(state);
				await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1));

				queue.owner = nextOwner;
				auth.user = nextOwner ? { id: nextOwner } : null;
				fail();
				await submitting;

				expect(queueExpenseEdit).not.toHaveBeenCalled();
				expect(addNotification).not.toHaveBeenCalled();
				expect(syncManager.requestAutoSync).not.toHaveBeenCalled();
				expect(gotoDynamic).not.toHaveBeenCalled();
				expect(state.submitError).toBeNull();
			}
		);

		test('when the user signs out while the edit is being stored, it stays in their own queue with no toast or return', async () => {
			expenseApiMock.updateExpense.mockRejectedValueOnce(
				new NetworkError(new TypeError('offline'))
			);
			const store = holdOutboxWrite();
			const state = onlineEdit();
			const submitting = submitExpense(state);
			await vi.waitFor(() => expect(queueExpenseEdit).toHaveBeenCalledTimes(1));

			queue.owner = null;
			auth.user = null;
			store(true);
			await submitting;

			expect(queueExpenseEdit.mock.calls[0]?.[2]).toBe('alice');
			expect(addNotification).not.toHaveBeenCalled();
			expect(syncManager.requestAutoSync).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
		});

		test('a PUT that lands after the user signed out shows no toast and does not navigate', async () => {
			let answer: (saved: unknown) => void = () => undefined;
			expenseApiMock.updateExpense.mockReturnValueOnce(
				new Promise(resolve => {
					answer = resolve;
				})
			);
			const state = onlineEdit();
			const submitting = submitExpense(state);
			await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1));

			queue.owner = null;
			auth.user = null;
			answer({ ...state.originalExpense, amount: 120.5, updatedAt: '2025-03-11T12:00:00.000Z' });
			await submitting;

			expect(addNotification).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
		});

		test.each([
			['points only', false],
			['points and labels', true]
		])(
			'location data (%s) deleted while the PUT was out is not written to the device',
			async (_name, labels) => {
				const fail = holdPut();
				const state = withNewPoint(onlineEdit());
				const submitting = submitExpense(state);
				await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1));
				expect(expenseApiMock.updateExpense.mock.calls[0]?.[1]).toHaveProperty('latE6', 51_500_000);

				markLocationsCleared('alice', labels);
				fail();
				await submitting;

				const changes = queuedChanges();
				expect(changes).toHaveProperty('amount', 120.5);
				expect(changes).not.toHaveProperty('latE6');
				expect(changes).not.toHaveProperty('lngE6');
				expect(changes).not.toHaveProperty('locPrecision');
				if (labels) expect(changes).not.toHaveProperty('location');
				else expect(changes).toHaveProperty('location', 'Main St');
				expect(clearQueuedLocations).not.toHaveBeenCalled();
				notified('info', OFFLINE_EDIT_QUEUED);
			}
		);

		test('location data deleted while the edit is being stored is scrubbed from the queue once it is written', async () => {
			expenseApiMock.updateExpense.mockRejectedValueOnce(
				new NetworkError(new TypeError('offline'))
			);
			const store = holdOutboxWrite();
			const state = withNewPoint(onlineEdit());
			const submitting = submitExpense(state);
			await vi.waitFor(() => expect(queueExpenseEdit).toHaveBeenCalledTimes(1));
			expect(queuedChanges()).toHaveProperty('latE6', 51_500_000);

			markLocationsCleared('alice', true);
			store(true);
			await submitting;

			expect(clearQueuedLocations).toHaveBeenCalledExactlyOnceWith(true);
			notified('info', OFFLINE_EDIT_QUEUED);
		});
	});
});

describe('submitExpense — split create', () => {
	test('creates an even split, uploads photos to the first sibling and navigates', async () => {
		expenseApiMock.createSplitExpense.mockResolvedValue(
			makeSplitGroup([makeExpense('sib-1'), makeExpense('sib-2')])
		);
		expenseApiMock.uploadPhoto.mockResolvedValue({});
		const state = createState();
		state.isSplit = true;
		state.selectedVehicleIds = ['v1', 'v2'];
		state.formData.tags = ['shared'];
		const file = new File(['x'], 'r.jpg');
		state.pendingFiles = [file];
		await submitExpense(state);
		expect(expenseApiMock.createSplitExpense).toHaveBeenCalledWith({
			splitConfig: { method: 'even', vehicleIds: ['v1', 'v2'] },
			category: 'maintenance',
			tags: ['shared'],
			date: expect.any(String),
			description: 'Brakes',
			totalAmount: 120.5
		});
		expect(expenseApiMock.uploadPhoto).toHaveBeenCalledWith('expense', 'sib-1', file);
		notified('success', 'Split expense created successfully');
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
	});

	test('omits empty tags and description and skips uploads when no sibling is returned', async () => {
		expenseApiMock.createSplitExpense.mockResolvedValue(makeSplitGroup([]));
		const state = createState();
		state.isSplit = true;
		state.selectedVehicleIds = ['v1', 'v2'];
		state.formData.description = '';
		state.pendingFiles = [new File(['x'], 'r.jpg')];
		await submitExpense(state);
		expect(expenseApiMock.createSplitExpense).toHaveBeenCalledWith(
			expect.objectContaining({ tags: undefined, description: undefined })
		);
		expect(expenseApiMock.uploadPhoto).not.toHaveBeenCalled();
		notified('success', 'Split expense created successfully');
	});

	test('a split with only one vehicle selected is saved as a regular expense', async () => {
		const state = createState();
		state.isSplit = true;
		state.selectedVehicleIds = ['v1'];
		await submitExpense(state);
		expect(expenseApiMock.createSplitExpense).not.toHaveBeenCalled();
		expect(addOfflineExpense).toHaveBeenCalledWith(
			expect.objectContaining({ vehicleId: 'v1' }),
			[],
			expect.any(String),
			'alice'
		);
	});
});

describe('submitExpense — offline and failure queuing', () => {
	test('offline saves are queued locally and the user is told they will sync', async () => {
		online.current = false;
		const state = createState();
		await submitExpense(state);
		expect(expenseApiMock.createExpense).not.toHaveBeenCalled();
		expect(addOfflineExpense).toHaveBeenCalledWith(
			expect.objectContaining({ vehicleId: 'v1', amount: 120.5, category: 'maintenance' }),
			[],
			expect.any(String),
			'alice'
		);
		notified('info', 'Expense saved offline. Will sync when online.');
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
	});

	test('offline saves queue the pending photos, made smaller, and ask to keep the data', async () => {
		online.current = false;
		const photo = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
		const state = createState();
		state.pendingFiles = [photo];
		await submitExpense(state);
		expect(shrinkPhotos).toHaveBeenCalledWith([photo]);
		const [, queued] = addOfflineExpense.mock.calls[0] as unknown as [unknown, File[]];
		expect(queued.map(file => file.name)).toEqual(['small-receipt.jpg']);
		await vi.waitFor(() => expect(keepDeviceDataOnce).toHaveBeenCalledTimes(1));
	});

	test('an offline save with no room left for photos keeps the user on the form', async () => {
		online.current = false;
		hasRoomForQueuedPhotos.mockResolvedValueOnce(false);
		const state = createState();
		state.pendingFiles = [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })];
		await submitExpense(state);
		expect(addOfflineExpense).not.toHaveBeenCalled();
		expect(state.submitError).toBe(QUEUED_PHOTOS_FULL_MESSAGE);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: QUEUED_PHOTOS_FULL_MESSAGE })
		);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('an offline save still queues the original photos when shrinking fails', async () => {
		online.current = false;
		shrinkPhotos.mockRejectedValueOnce(new Error('shrinker unavailable'));
		const photo = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
		const state = createState();
		state.pendingFiles = [photo];
		await submitExpense(state);
		expect(addOfflineExpense).toHaveBeenCalledWith(
			expect.anything(),
			[photo],
			expect.any(String),
			'alice'
		);
		notified('info', 'Expense saved offline. Will sync when online.');
	});

	test('a failed online save with no room left for photos keeps the user on the form', async () => {
		addOfflineExpense.mockReturnValueOnce(false);
		expenseApiMock.createExpense.mockRejectedValue(new ApiError('Unavailable', 503));
		hasRoomForQueuedPhotos.mockResolvedValueOnce(false);
		const state = createState();
		state.pendingFiles = [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })];
		await submitExpense(state);
		expect(addOfflineExpense).toHaveBeenCalledTimes(1);
		expect(state.submitError).toBe(QUEUED_PHOTOS_FULL_MESSAGE);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: QUEUED_PHOTOS_FULL_MESSAGE })
		);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('online saves upload photos at full size', async () => {
		const photo = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
		const state = createState();
		state.pendingFiles = [photo];
		await submitExpense(state);
		expect(shrinkPhotos).not.toHaveBeenCalled();
		expect(addOfflineExpense).toHaveBeenCalledWith(
			expect.anything(),
			[photo],
			expect.any(String),
			'alice'
		);
		expect(keepDeviceDataOnce).not.toHaveBeenCalled();
	});

	test('offline save that cannot be stored keeps the user on the form', async () => {
		online.current = false;
		addOfflineExpense.mockReturnValue(false);
		const state = createState();
		await submitExpense(state);
		expect(state.submitError).toBe(UNQUEUED_SAVE_MESSAGE);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: UNQUEUED_SAVE_MESSAGE, urgent: true })
		);
		expect(gotoDynamic).not.toHaveBeenCalled();
		expect(state.isSubmitting).toBe(false);
	});

	test('a direct save that fails transiently is queued with a connection warning', async () => {
		addOfflineExpense.mockReturnValueOnce(false);
		expenseApiMock.createExpense.mockRejectedValue(new ApiError('Unavailable', 503));
		const state = createState();
		await submitExpense(state);
		expect(addOfflineExpense).toHaveBeenCalledTimes(2);
		notified('warning', 'Saved offline due to connection issue. Will sync when online.');
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
	});

	test('a direct save refused for auth is queued with a sign-in warning', async () => {
		addOfflineExpense.mockReturnValueOnce(false);
		expenseApiMock.createExpense.mockRejectedValue(
			new ApiError('Unauthorized', 401, undefined, 'AuthenticationError')
		);
		const state = createState();
		await submitExpense(state);
		notified('warning', 'Signed out — saved on this device. Sign in to sync it.');
	});

	test('an expired session whose save cannot be stored says the expense was not saved', async () => {
		expenseApiMock.createExpense.mockRejectedValue(
			new ApiError('Unauthorized', 401, undefined, 'AuthenticationError')
		);
		addOfflineExpense.mockReturnValue(false);
		const state = createState();
		await submitExpense(state);
		expect(state.submitError).toBe(UNQUEUED_AFTER_SESSION_END_MESSAGE);
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				message: UNQUEUED_AFTER_SESSION_END_MESSAGE,
				urgent: true
			})
		);
	});

	test('a queued failure that cannot be stored reports the unqueued message', async () => {
		expenseApiMock.createExpense.mockRejectedValue(new TypeError('Failed to fetch'));
		addOfflineExpense.mockReturnValue(false);
		const state = createState();
		await submitExpense(state);
		expect(state.submitError).toBe(UNQUEUED_SAVE_MESSAGE);
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('a direct save refused by the server is not queued again and surfaces the server message', async () => {
		addOfflineExpense.mockReturnValueOnce(false);
		expenseApiMock.createExpense.mockRejectedValue(new ApiError('Invalid category', 422));
		const state = createState();
		await submitExpense(state);
		expect(addOfflineExpense).toHaveBeenCalledTimes(1);
		expect(state.submitError).toBe("Couldn't save this expense. Invalid category.");
		expect(addNotification).not.toHaveBeenCalled();
	});

	test('a transient split create failure is not queued', async () => {
		expenseApiMock.createSplitExpense.mockRejectedValue(new ApiError('Bad gateway', 502));
		const state = createState();
		state.isSplit = true;
		state.selectedVehicleIds = ['v1', 'v2'];
		await submitExpense(state);
		expect(addOfflineExpense).not.toHaveBeenCalled();
		expect(state.submitError).toBe(
			"Couldn't save this expense. Something went wrong on our side. Try again in a moment."
		);
	});
});

describe('deleteExpense', () => {
	const loaded = makeExpense('e1');

	test('does nothing without an expense id', async () => {
		const state = createState();
		await deleteExpense(state);
		expect(scheduleDelete).not.toHaveBeenCalled();
	});

	test('hands the expense to the Undo window and returns to the list straight away', async () => {
		const state = createState('e1');
		state.originalExpense = loaded;
		state.showDeleteConfirm = true;
		await deleteExpense(state);
		expect(scheduleDelete).toHaveBeenCalledWith(loaded, undefined, undefined);
		expect(expenseApiMock.deleteExpense).not.toHaveBeenCalled();
		expect(gotoDynamic).toHaveBeenCalledWith('/expenses');
		expect(state.showDeleteConfirm).toBe(false);
	});

	test('in the demo garage nothing is scheduled and the dialog stays as it was', async () => {
		auth.user = { demo: true };
		try {
			const state = createState('e1');
			state.originalExpense = loaded;
			state.showDeleteConfirm = true;
			await deleteExpense(state);
			expect(scheduleDelete).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
			expect(state.showDeleteConfirm).toBe(true);
		} finally {
			auth.user = null;
		}
	});

	test('the delete names the expense after its own car, not the one picked in the form', async () => {
		const state = createState('e1');
		state.originalExpense = loaded;
		state.vehicles = [
			makeVehicle(loaded.vehicleId, { vehicleType: 'electric' }),
			makeVehicle('other', { vehicleType: 'gas' })
		];
		state.formData.vehicleId = 'other';
		await deleteExpense(state);
		expect(scheduleDelete).toHaveBeenCalledWith(loaded, undefined, 'electric');
	});

	test('a split expense is scheduled as its whole group', async () => {
		const state = createState('e1');
		state.originalExpense = loaded;
		state.groupId = 'g1';
		await deleteExpense(state);
		expect(scheduleDelete).toHaveBeenCalledWith({ ...loaded, groupId: 'g1' }, undefined, undefined);
	});
});
