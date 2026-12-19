import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Expense, User } from '#lib/types/index.ts';

const appStore = vi.hoisted(() => ({
	addNotification: vi.fn(),
	dismissToast: vi.fn(),
	reset: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		deleteExpense: vi.fn(),
		deleteSplitExpense: vi.fn(),
		updateExpense: vi.fn(),
		getExpense: vi.fn()
	}
}));

const queueExpenseDelete = vi.hoisted(() => vi.fn(async (..._: unknown[]) => true));
vi.mock('#lib/utils/sync/expense-outbox.ts', async importActual => ({
	...(await importActual<typeof import('#lib/utils/sync/expense-outbox.ts')>()),
	queueExpenseDelete
}));

import { expenseApi } from '#lib/services/expense-api.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { ApiError, RequestTimeoutError } from '#lib/utils/error-handling.ts';
import {
	QUEUED_DELETE_MESSAGE,
	UNDO_WINDOW_MS,
	isDeleteHidden,
	resetPendingDeletes,
	scheduleDelete
} from '../pending-deletes.svelte.ts';
import {
	resetPendingEdits,
	retryEdit,
	scheduleEdit,
	shownExpense,
	undoEdit
} from '../pending-edits.svelte.ts';

const person = (id: string) => ({ id, email: `${id}@example.com`, displayName: id }) as User;
const expense = (over: Partial<Expense> = {}) =>
	({
		id: 'e1',
		vehicleId: 'v1',
		tags: [],
		category: 'fuel',
		amount: 40,
		date: '2026-11-20T12:00:00.000Z',
		updatedAt: '2026-11-20T12:00:00.000Z',
		...over
	}) as Expense;
const messages = () =>
	appStore.addNotification.mock.calls.map(([n]) => (n as { message: string }).message);

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	authStore.setUser(person('a'));
});
afterEach(() => {
	onlineStatus.current = true;
	resetPendingDeletes();
	resetPendingEdits();
	authStore.clearUser();
	vi.useRealTimers();
});

describe('pending changes are cancelled when the account changes', () => {
	test('a delete still waiting for Undo is not sent', async () => {
		scheduleDelete(expense());
		authStore.setUser(person('b'));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
		expect(isDeleteHidden(expense())).toBe(false);
	});

	test('a session check that finds another account cancels the waiting delete', async () => {
		const me = { user: person('b'), session: { expiresAt: '2099-01-01' } };
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(JSON.stringify({ success: true, data: me }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		scheduleDelete(expense());
		await authStore.recheckSession();
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(authStore.user?.id).toBe('b');
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
	});

	test('a delete waiting at sign-out is not sent', async () => {
		scheduleDelete(expense());
		authStore.clearUser();
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
	});

	test('a delete that fails after the switch shows no error', async () => {
		let fail!: (error: unknown) => void;
		vi.mocked(expenseApi.deleteExpense).mockReturnValue(
			new Promise((_, reject) => (fail = reject))
		);
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		authStore.setUser(person('b'));
		fail(new ApiError('down', 500));
		await vi.advanceTimersByTimeAsync(0);
		expect(messages().some(m => m.startsWith('Couldn’t delete'))).toBe(false);
	});

	test('a delete the new account schedules is still sent', async () => {
		vi.mocked(expenseApi.deleteExpense).mockResolvedValue(undefined);
		scheduleDelete(expense());
		authStore.setUser(person('b'));
		scheduleDelete(expense({ id: 'e2' }));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).toHaveBeenCalledTimes(1);
		expect(vi.mocked(expenseApi.deleteExpense).mock.calls[0]?.[0]).toBe('e2');
	});

	test('the same account signing in again keeps its waiting delete', async () => {
		vi.mocked(expenseApi.deleteExpense).mockResolvedValue(undefined);
		scheduleDelete(expense());
		authStore.setUser(person('a'));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).toHaveBeenCalledTimes(1);
	});

	test('an Undo queued behind an edit is not sent after the switch', async () => {
		let land!: (saved: Expense) => void;
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(
			new Promise(resolve => (land = resolve))
		);
		const before = expense();
		scheduleEdit(
			before,
			{ ...before, amount: 50 },
			{ vehicleId: before.vehicleId, category: before.category, amount: 50 }
		);
		undoEdit(before.id);
		await vi.advanceTimersByTimeAsync(0);
		authStore.setUser(person('b'));
		land({ ...before, amount: 50, updatedAt: '2026-11-21T12:00:00.000Z' });
		await vi.advanceTimersByTimeAsync(0);
		expect(expenseApi.updateExpense).toHaveBeenCalledTimes(1);
		expect(shownExpense(before).amount).toBe(40);
	});

	test('an edit that fails after the switch shows no error and cannot be retried', async () => {
		let fail!: (error: unknown) => void;
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(
			new Promise((_, reject) => (fail = reject))
		);
		const before = expense();
		scheduleEdit(
			before,
			{ ...before, amount: 50 },
			{ vehicleId: before.vehicleId, category: before.category, amount: 50 }
		);
		await vi.advanceTimersByTimeAsync(0);
		authStore.setUser(person('b'));
		fail(new ApiError('down', 500));
		await vi.advanceTimersByTimeAsync(0);
		retryEdit(before.id);
		await vi.advanceTimersByTimeAsync(0);
		expect(messages()).not.toContain("Your changes to the expense weren't saved");
		expect(expenseApi.updateExpense).toHaveBeenCalledTimes(1);
	});

	test('a delete waiting when the same account signs out and back in is not sent', async () => {
		scheduleDelete(expense());
		authStore.clearUser();
		authStore.setUser(person('a'));
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
	});

	test('an offline delete is saved on the device for the account that made it', async () => {
		queueExpenseDelete.mockResolvedValue(true);
		onlineStatus.current = false;
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		await vi.dynamicImportSettled();
		expect(queueExpenseDelete).toHaveBeenCalledTimes(1);
		expect(queueExpenseDelete.mock.calls[0]?.[1]).toBe('a');
	});

	test('an offline delete is not saved on the device once the account has changed', async () => {
		queueExpenseDelete.mockResolvedValue(true);
		onlineStatus.current = false;
		scheduleDelete(expense());
		vi.advanceTimersByTime(UNDO_WINDOW_MS + 100);
		authStore.setUser(person('b'));
		await vi.dynamicImportSettled();
		await vi.advanceTimersByTimeAsync(0);
		expect(queueExpenseDelete).not.toHaveBeenCalled();
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
		expect(messages()).not.toContain(QUEUED_DELETE_MESSAGE);
	});

	test('an offline delete saved while the account changes stays with its account quietly', async () => {
		let save!: (saved: boolean) => void;
		queueExpenseDelete.mockImplementationOnce(() => new Promise(done => (save = done)));
		onlineStatus.current = false;
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);
		await vi.dynamicImportSettled();
		expect(queueExpenseDelete.mock.calls[0]?.[1]).toBe('a');
		authStore.setUser(person('b'));
		save(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
		expect(messages()).not.toContain(QUEUED_DELETE_MESSAGE);
	});

	test('sign-out stops hiding and overlaying rows at once', () => {
		const before = expense();
		scheduleDelete(expense({ id: 'e2' }));
		scheduleEdit(
			before,
			{ ...before, amount: 50 },
			{ vehicleId: before.vehicleId, category: before.category, amount: 50 }
		);
		expect(isDeleteHidden(expense({ id: 'e2' }))).toBe(true);
		authStore.clearUser();
		expect(isDeleteHidden(expense({ id: 'e2' }))).toBe(false);
		expect(shownExpense(before).amount).toBe(40);
	});

	test('an edit that times out after the switch leaves nothing for the next account', async () => {
		let fail!: (error: unknown) => void;
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(
			new Promise((_, reject) => (fail = reject))
		);
		const before = expense();
		const payload = { vehicleId: before.vehicleId, category: before.category, amount: 50 };
		scheduleEdit(before, { ...before, amount: 50 }, payload);
		await vi.advanceTimersByTimeAsync(0);
		authStore.setUser(person('b'));
		fail(new RequestTimeoutError());
		await vi.advanceTimersByTimeAsync(0);

		vi.mocked(expenseApi.updateExpense).mockRejectedValueOnce(
			new ApiError('changed', 409, { updatedAt: null }, 'EXPENSE_CHANGED')
		);
		scheduleEdit(before, { ...before, amount: 50 }, payload);
		await vi.advanceTimersByTimeAsync(0);

		expect(expenseApi.getExpense).not.toHaveBeenCalled();
		expect(messages()).toContain('This expense changed elsewhere');
	});
});
