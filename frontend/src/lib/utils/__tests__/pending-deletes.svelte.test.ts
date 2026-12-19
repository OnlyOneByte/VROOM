import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Expense } from '#lib/types/index.ts';

const appStore = vi.hoisted(() => ({ addNotification: vi.fn(), dismissToast: vi.fn() }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { deleteExpense: vi.fn(), deleteSplitExpense: vi.fn() }
}));

const queueExpenseDelete = vi.hoisted(() => vi.fn(async () => true));
vi.mock('#lib/utils/sync/expense-outbox.ts', async importActual => ({
	...(await importActual<typeof import('#lib/utils/sync/expense-outbox.ts')>()),
	queueExpenseDelete
}));

import { expenseApi } from '#lib/services/expense-api.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';
import {
	QUEUED_DELETE_MESSAGE,
	UNDO_WINDOW_MS,
	deleteFailureStates,
	isDeleteHidden,
	resetPendingDeletes,
	retryDelete,
	scheduleDelete
} from '../pending-deletes.svelte.ts';

const expense = (over: Partial<Expense> = {}) =>
	({
		id: 'e1',
		vehicleId: 'v1',
		tags: [],
		category: 'fuel',
		amount: 40,
		date: '2026-11-20T12:00:00.000Z',
		...over
	}) as Expense;

function lastAction(): { label: string; onClick: () => void } {
	const call = appStore.addNotification.mock.calls.at(-1) as [{ action: never }];
	return call[0].action;
}

describe('deleting an expense waits for Undo', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.resetAllMocks();
		vi.mocked(expenseApi.deleteExpense).mockResolvedValue(undefined);
	});
	afterEach(() => {
		resetPendingDeletes();
		vi.useRealTimers();
	});

	test('both toasts name the expense, falling back to its category', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('down', 500));
		scheduleDelete(expense({ description: 'Car wash' }));
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'Deleted “Car wash”' })
		);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'Couldn’t delete “Car wash”', type: 'error' })
		);

		resetPendingDeletes();
		scheduleDelete(expense({ id: 'e2' }));
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'Deleted “Fuel”' })
		);
	});

	test('on an EV both toasts name a fuel entry as a charge', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('down', 500));
		scheduleDelete(expense(), undefined, 'electric');
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'Deleted “Charging”' })
		);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'Couldn’t delete “Charging”', type: 'error' })
		);
	});

	test('a delete the server refuses for lack of access offers no Retry, in the toast or on the row', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('no access', 403));
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);

		const failure = appStore.addNotification.mock.calls.at(-1)?.[0] as Record<string, unknown>;
		expect(failure).toMatchObject({ type: 'error' });
		expect(failure).not.toHaveProperty('action');
		expect(deleteFailureStates([expense()])).toEqual([
			['e1', expect.objectContaining({ status: 'failed', kind: 'delete', editable: false })]
		]);
	});

	test('the row hides at once, and Undo brings it back without sending a DELETE', async () => {
		scheduleDelete(expense());
		expect(isDeleteHidden(expense())).toBe(true);
		expect(appStore.addNotification).toHaveBeenCalledTimes(1);
		expect(lastAction().label).toBe('Undo');

		lastAction().onClick();
		expect(isDeleteHidden(expense())).toBe(false);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
		expect(appStore.addNotification).toHaveBeenCalledTimes(1);
	});

	test('the DELETE goes out only once the window ends, then the list refreshes and the row stays gone', async () => {
		const refresh = vi.fn();
		scheduleDelete(expense(), refresh);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 100);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(200);
		expect(expenseApi.deleteExpense).toHaveBeenCalledWith('e1', { keepalive: true });
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(isDeleteHidden(expense())).toBe(true);
		expect(appStore.addNotification).toHaveBeenCalledTimes(1);
	});

	test('the Undo toast is taken down when the DELETE goes out, even if it was held open', async () => {
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(appStore.dismissToast).toHaveBeenCalledWith('expense-delete-e1');
		lastAction().onClick();
		expect(isDeleteHidden(expense())).toBe(true);
	});

	test('deleting again after a failure starts a new Undo window', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('down', 500));
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(isDeleteHidden(expense())).toBe(false);

		scheduleDelete(expense());
		expect(isDeleteHidden(expense())).toBe(true);
		expect(lastAction().label).toBe('Undo');
		expect(appStore.dismissToast.mock.invocationCallOrder.at(-1)!).toBeLessThan(
			appStore.addNotification.mock.invocationCallOrder.at(-1)!
		);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(expenseApi.deleteExpense).toHaveBeenCalledTimes(2);
	});

	test('a split hides every vehicle portion and is deleted as one group', async () => {
		scheduleDelete(expense({ id: 'a', groupId: 'g' }));
		expect(isDeleteHidden(expense({ id: 'b', groupId: 'g' }))).toBe(true);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(expenseApi.deleteSplitExpense).toHaveBeenCalledWith('g', { keepalive: true });
	});

	test('a failed DELETE brings the row back with its error and one Retry toast, and Retry sends again', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('SQLITE_BUSY', 500));
		const refresh = vi.fn();
		scheduleDelete(expense(), refresh);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);

		expect(isDeleteHidden(expense())).toBe(false);
		const [[id, state] = []] = deleteFailureStates([expense()]);
		expect(id).toBe('e1');
		expect(state).toMatchObject({ status: 'failed', kind: 'delete' });
		expect(state?.error).not.toContain('SQLITE_BUSY');
		expect(refresh).not.toHaveBeenCalled();
		expect(appStore.addNotification).toHaveBeenCalledTimes(2);
		expect(lastAction().label).toBe('Retry');
		expect(appStore.dismissToast).toHaveBeenCalledExactlyOnceWith('expense-delete-e1');
		expect(appStore.dismissToast.mock.invocationCallOrder[0]!).toBeLessThan(
			appStore.addNotification.mock.invocationCallOrder[1]!
		);

		retryDelete('e1');
		expect(appStore.dismissToast).toHaveBeenCalledWith('expense-delete-e1');
		await vi.advanceTimersByTimeAsync(0);
		expect(expenseApi.deleteExpense).toHaveBeenCalledTimes(2);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(deleteFailureStates([expense()])).toEqual([]);
	});
});

describe('deleting an expense while offline', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.resetAllMocks();
		queueExpenseDelete.mockResolvedValue(true);
		vi.mocked(expenseApi.deleteExpense).mockResolvedValue(undefined);
	});
	afterEach(() => {
		onlineStatus.current = true;
		resetPendingDeletes();
		vi.useRealTimers();
	});

	test('keeps the Undo window, then queues the delete instead of sending it', async () => {
		onlineStatus.current = false;
		scheduleDelete(expense({ updatedAt: '2026-11-20T12:00:00.000Z' }));
		expect(lastAction().label).toBe('Undo');

		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 100);
		expect(queueExpenseDelete).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(200);
		await vi.dynamicImportSettled();

		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
		expect(queueExpenseDelete).toHaveBeenCalledExactlyOnceWith(
			{ serverId: 'e1', vehicleId: 'v1', updatedAt: '2026-11-20T12:00:00.000Z' },
			null
		);
		expect(appStore.addNotification).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: QUEUED_DELETE_MESSAGE })
		);
		expect(deleteFailureStates([expense()])).toEqual([]);
	});

	test('Undo inside the 5 s queues nothing', async () => {
		onlineStatus.current = false;
		scheduleDelete(expense());
		lastAction().onClick();
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);

		expect(queueExpenseDelete).not.toHaveBeenCalled();
		expect(isDeleteHidden(expense())).toBe(false);
	});

	test('a DELETE that fails on the network is queued; a server refusal is not', async () => {
		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new NetworkError(new Error('down')));
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		await vi.dynamicImportSettled();
		expect(queueExpenseDelete).toHaveBeenCalledTimes(1);

		vi.mocked(expenseApi.deleteExpense).mockRejectedValueOnce(new ApiError('busy', 500));
		scheduleDelete(expense({ id: 'e2' }));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(queueExpenseDelete).toHaveBeenCalledTimes(1);
		expect(deleteFailureStates([expense({ id: 'e2' })])).toHaveLength(1);
	});

	test('a split expense still needs a connection', async () => {
		onlineStatus.current = false;
		vi.mocked(expenseApi.deleteSplitExpense).mockRejectedValueOnce(
			new NetworkError(new Error('down'))
		);
		scheduleDelete(expense({ groupId: 'g' }));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);

		expect(queueExpenseDelete).not.toHaveBeenCalled();
	});
});
