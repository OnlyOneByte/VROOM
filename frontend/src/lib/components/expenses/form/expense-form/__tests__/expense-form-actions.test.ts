import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	ApiError,
	NETWORK_FAILURE_MESSAGE,
	NetworkError,
	REQUEST_TIMEOUT_MESSAGE,
	RequestTimeoutError
} from '#lib/utils/error-handling.ts';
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
const auth = vi.hoisted(() => ({ user: null as { demo?: boolean } | null }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth, onSignOut: vi.fn() }));
const scheduleDelete = vi.hoisted(() => vi.fn());
vi.mock('#lib/utils/pending-deletes.svelte.ts', () => ({ scheduleDelete, UNDO_WINDOW_MS: 5000 }));
const { loadOfflineExpenses, removeOfflineExpense, syncState } = vi.hoisted(() => ({
	loadOfflineExpenses: vi.fn((): Array<Record<string, unknown>> => []),
	removeOfflineExpense: vi.fn(),
	syncState: { current: 'idle' }
}));
const queueExpenseEdit = vi.hoisted(() => vi.fn(async () => true));
const hasRoomForQueuedPhotos = vi.hoisted(() => vi.fn(async (_photos: File[]) => true));
const shrinkPhotos = vi.hoisted(() =>
	vi.fn(async (files: File[]) => files.map(file => new File(['x'], `small-${file.name}`)))
);
const keepDeviceDataOnce = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('#lib/utils/shrink-photo.ts', () => ({ shrinkPhotos }));
vi.mock('#lib/utils/device-storage.ts', () => ({ keepDeviceDataOnce }));
vi.mock('#lib/utils/sync/expense-outbox.ts', () => ({
	queueExpenseEdit,
	addOfflineExpense,
	loadOfflineExpenses,
	removeOfflineExpense
}));
vi.mock('#lib/utils/offline-owner.ts', () => ({ currentOfflineQueueOwner: () => 'alice' }));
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
	offlineEditQueued,
	openExpenseForm
} = await import('../expense-form-actions');
const { resetPendingEdits } = await import('#lib/utils/pending-edits.svelte.ts');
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
			expect.objectContaining({ amount: 120.5 })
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
	const LANDED = { amount: 120.5, updatedAt: '2025-03-11T12:00:00.000Z' };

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

	function holdPut() {
		const held: { answer: (saved: unknown) => void; fail: (error: unknown) => void } = {
			answer: () => undefined,
			fail: () => undefined
		};
		expenseApiMock.updateExpense.mockReturnValueOnce(
			new Promise((resolve, reject) => {
				held.answer = resolve;
				held.fail = reject;
			})
		);
		return held;
	}

	function successToasts() {
		return addNotification.mock.calls.filter(([n]) => (n as { type: string }).type === 'success');
	}

	async function putSent() {
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1));
	}

	beforeEach(() => {
		resetPendingEdits();
		history.replaceState(null, '', '/expenses/e1/edit?returnTo=/expenses');
	});

	afterEach(() => {
		history.replaceState(null, '', '/');
	});

	test('the saved toast and the return to the list wait for the PUT to succeed, with Save pending meanwhile', async () => {
		const put = holdPut();
		const state = onlineEdit();
		const submitting = submitExpense(state);

		await putSent();
		expect(state.isSubmitting).toBe(true);
		expect(successToasts()).toEqual([]);
		expect(gotoDynamic).not.toHaveBeenCalled();

		put.answer({ ...state.originalExpense, ...LANDED });
		await submitting;

		savedWithUndo('Saved $120.50');
		expect(gotoDynamic).toHaveBeenCalledExactlyOnceWith('/expenses');
		expect(state.isSubmitting).toBe(false);
		expect(queueExpenseEdit).not.toHaveBeenCalled();
	});

	test('Undo on the saved toast sends the old values back', async () => {
		expenseApiMock.updateExpense.mockResolvedValue({ ...makeExpense('e1'), ...LANDED });
		await submitExpense(onlineEdit());

		const toast = addNotification.mock.calls
			.map(([n]) => n as { action?: { label: string; onClick: () => void } })
			.find(n => n.action?.label === 'Undo');
		toast?.action?.onClick();

		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(2));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 99 }),
			expect.objectContaining({ expectedUpdatedAt: LANDED.updatedAt })
		);
	});

	test.each([
		[
			'a network failure',
			new NetworkError(new TypeError('Failed to fetch')),
			NETWORK_FAILURE_MESSAGE
		],
		['a save that times out', new RequestTimeoutError(), REQUEST_TIMEOUT_MESSAGE],
		['a 4xx refusal', new ApiError('Amount is too large', 400), 'Amount is too large.'],
		[
			'a 5xx error',
			new ApiError('Database unavailable', 503),
			'Something went wrong on our side. Try again in a moment.'
		]
	])(
		'%s shows the error toast, keeps the input on the form and writes nothing to the outbox',
		async (_name, failure, reason) => {
			expenseApiMock.updateExpense.mockRejectedValueOnce(failure);
			const state = onlineEdit();
			await submitExpense(state);

			expect(addNotification).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ type: 'error', message: NOT_SAVED, description: reason })
			);
			expect(state.submitError).toBe(`Couldn't save this expense. ${reason}`);
			expect(state.formData.amount).toBe('120.50');
			expect(state.formData.description).toBe('Brakes');
			expect(queueExpenseEdit).not.toHaveBeenCalled();
			expect(addOfflineExpense).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
			expect(state.isSubmitting).toBe(false);
		}
	);

	const leaveTheForm = {
		'the form was closed': (close: () => void) => close(),
		'the route changed': () => history.pushState(null, '', '/expenses/new')
	};

	test.each(Object.keys(leaveTheForm))(
		'a PUT that succeeds after %s neither navigates nor toasts',
		async name => {
			const put = holdPut();
			const state = onlineEdit();
			const close = openExpenseForm(state);
			const submitting = submitExpense(state);
			await putSent();

			leaveTheForm[name as keyof typeof leaveTheForm](close);
			put.answer({ ...state.originalExpense, ...LANDED });
			await submitting;

			expect(addNotification).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
			expect(state.submitError).toBeNull();
		}
	);

	test.each(Object.keys(leaveTheForm))(
		'a PUT that fails after %s shows no toast and leaves the form state alone',
		async name => {
			const put = holdPut();
			const state = onlineEdit();
			const close = openExpenseForm(state);
			const submitting = submitExpense(state);
			await putSent();

			leaveTheForm[name as keyof typeof leaveTheForm](close);
			put.fail(new ApiError('Database unavailable', 503));
			await submitting;

			expect(addNotification).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
			expect(state.submitError).toBeNull();
			expect(queueExpenseEdit).not.toHaveBeenCalled();
		}
	);

	test('a form reopened before an earlier save lands sends the version its own values came from', async () => {
		const put = holdPut();
		const first = onlineEdit();
		const close = openExpenseForm(first);
		const submitting = submitExpense(first);
		await putSent();
		close();

		const second = onlineEdit();
		second.formData.amount = '99.00';
		second.formData.description = 'Brake pads';
		openExpenseForm(second);
		put.answer({ ...first.originalExpense, ...LANDED });
		await submitting;

		expenseApiMock.updateExpense.mockResolvedValueOnce({ ...makeExpense('e1'), ...LANDED });
		await submitExpense(second);

		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 99, description: 'Brake pads' }),
			expect.objectContaining({ expectedUpdatedAt: '2025-03-10T12:00:00.000Z' })
		);
	});

	function undoButtons() {
		return addNotification.mock.calls
			.map(([n]) => n as { action?: { label: string; onClick: () => void } })
			.flatMap(n => (n.action?.label === 'Undo' ? [n.action.onClick] : []));
	}

	function reopenedAt(amount: string, updatedAt: string, from: number) {
		const state = onlineEdit();
		state.originalExpense = { ...state.originalExpense!, amount: from, updatedAt };
		state.formData.amount = amount;
		openExpenseForm(state);
		return state;
	}

	const V1 = '2025-03-11T12:00:00.000Z';
	const V2 = '2025-03-12T12:00:00.000Z';

	test('a save made while an earlier one is still unanswered waits for it, so its Undo restores the value it replaced', async () => {
		const first = holdPut();
		const a = onlineEdit();
		const closeA = openExpenseForm(a);
		const savingA = submitExpense(a);
		await putSent();
		closeA();

		const b = reopenedAt('130.00', V1, 120.5);
		const second = holdPut();
		const savingB = submitExpense(b);
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(1);

		first.answer({ ...a.originalExpense, amount: 120.5, updatedAt: V1 });
		await savingA;
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(2));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 130 }),
			expect.objectContaining({ expectedUpdatedAt: V1 })
		);
		second.answer({ ...b.originalExpense, amount: 130, updatedAt: V2 });
		await savingB;

		expect(undoButtons()).toHaveLength(1);
		undoButtons()[0]?.();
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(3));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 120.5 }),
			expect.objectContaining({ expectedUpdatedAt: V2 })
		);
	});

	test('Undo on an older saved toast does nothing once a newer save has landed', async () => {
		expenseApiMock.updateExpense.mockResolvedValueOnce({ ...makeExpense('e1'), ...LANDED });
		await submitExpense(onlineEdit());
		expenseApiMock.updateExpense.mockResolvedValueOnce({
			...makeExpense('e1'),
			amount: 130,
			updatedAt: V2
		});
		await submitExpense(reopenedAt('130.00', LANDED.updatedAt, LANDED.amount));

		const [olderUndo, newerUndo] = undoButtons();
		olderUndo?.();
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(2);

		newerUndo?.();
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(3));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: LANDED.amount }),
			expect.objectContaining({ expectedUpdatedAt: V2 })
		);
	});

	test('a save that lands after an Undo pressed while it was pending keeps that Undo and offers no other', async () => {
		expenseApiMock.updateExpense.mockResolvedValueOnce({ ...makeExpense('e1'), ...LANDED });
		await submitExpense(onlineEdit());
		const [olderUndo] = undoButtons();

		const pending = holdPut();
		const saving = submitExpense(reopenedAt('130.00', LANDED.updatedAt, LANDED.amount));
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(2));
		olderUndo?.();
		pending.answer({ ...makeExpense('e1'), amount: 130, updatedAt: V2 });
		await saving;

		expect(undoButtons()).toHaveLength(1);
		await vi.waitFor(() => expect(expenseApiMock.updateExpense).toHaveBeenCalledTimes(3));
		expect(expenseApiMock.updateExpense).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ amount: 99 }),
			expect.objectContaining({ expectedUpdatedAt: V2 })
		);
	});

	test('a form opened again on the same expense still returns to the list after its own save', async () => {
		expenseApiMock.updateExpense.mockResolvedValueOnce({ ...makeExpense('e1'), ...LANDED });
		const state = onlineEdit();
		openExpenseForm(state)();
		openExpenseForm(state);
		await submitExpense(state);

		savedWithUndo('Saved $120.50');
		expect(gotoDynamic).toHaveBeenCalledExactlyOnceWith('/expenses');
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
