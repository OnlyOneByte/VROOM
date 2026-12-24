import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Expense } from '#lib/types/index.ts';

const appStore = vi.hoisted(() => ({
	addNotification: vi.fn(),
	dismissToast: vi.fn(),
	reset: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { updateExpense: vi.fn(), getExpense: vi.fn() }
}));

import { expenseApi } from '#lib/services/expense-api.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import {
	editFailureStates,
	resetPendingEdits,
	retryEdit,
	scheduleEdit,
	shownExpense,
	undoEdit
} from '../pending-edits.svelte.ts';

const saved = {
	id: 'e1',
	vehicleId: 'v1',
	tags: [],
	category: 'fuel',
	amount: 40,
	date: '2026-11-20T12:00:00.000Z',
	description: 'Arco',
	updatedAt: '2026-11-20T12:00:00.000Z'
} as unknown as Expense;
const changed = { ...saved, amount: 55, description: 'Shell' };
const payload = { vehicleId: 'v1', category: 'fuel', amount: 55 } as never;

function deferred() {
	let resolve: (value: Expense) => void = () => {};
	let reject: (reason: unknown) => void = () => {};
	const promise = new Promise<Expense>((res, rej) => ((resolve = res), (reject = rej)));
	return { promise, resolve, reject };
}

describe('leaving the page while an edit is still saving', () => {
	const guards = new Set<Parameters<typeof window.addEventListener>[1]>();

	beforeEach(() => {
		vi.resetAllMocks();
		guards.clear();
		vi.mocked(window.addEventListener).mockImplementation((name, listener) => {
			if (name === 'beforeunload' && listener) guards.add(listener);
		});
		vi.mocked(window.removeEventListener).mockImplementation((name, listener) => {
			if (name === 'beforeunload' && listener) guards.delete(listener);
		});
	});
	afterEach(async () => {
		authStore.clearUser();
		resetPendingEdits();
		await flush();
		expect(leaveGuards()).toEqual([]);
	});

	const flush = () => new Promise(resolve => setTimeout(resolve, 0));
	const leaveGuards = () => [...guards];
	const other = { ...saved, id: 'e2' };

	test('nothing guards the page when no edit is saving', () => {
		shownExpense(saved);
		retryEdit('e1');
		undoEdit('e1');
		resetPendingEdits();

		expect(leaveGuards()).toEqual([]);
		expect(window.addEventListener).not.toHaveBeenCalledWith('beforeunload', expect.anything());
	});

	test('the first saving edit asks the browser to confirm before leaving', async () => {
		const put = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValue(put.promise);

		scheduleEdit(saved, changed, payload);

		const [guard] = leaveGuards();
		expect(leaveGuards()).toHaveLength(1);
		expect(guard).toBeTypeOf('function');
		const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
		event.returnValue = 'unset';
		if (typeof guard === 'function') guard(event);
		expect(event.defaultPrevented).toBe(true);
		expect(event.returnValue).toBe('');

		put.resolve(changed);
		await flush();
	});

	test('with two edits saving, the guard stays when one lands and goes after the other', async () => {
		const first = deferred();
		const second = deferred();
		vi.mocked(expenseApi.updateExpense)
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);

		scheduleEdit(saved, changed, payload);
		scheduleEdit(other, { ...other, amount: 70 }, payload);
		await vi.waitFor(() => expect(expenseApi.updateExpense).toHaveBeenCalledTimes(2));
		expect(leaveGuards()).toHaveLength(1);

		first.resolve(changed);
		await flush();
		expect(leaveGuards()).toHaveLength(1);

		second.resolve({ ...other, amount: 70 });
		await flush();
		expect(leaveGuards()).toEqual([]);
		expect(
			vi.mocked(window.addEventListener).mock.calls.filter(([name]) => name === 'beforeunload')
		).toHaveLength(1);
	});

	test('the guard goes once the save lands', async () => {
		const put = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValue(put.promise);
		scheduleEdit(saved, changed, payload);
		expect(leaveGuards()).toHaveLength(1);

		put.resolve(changed);
		await flush();

		expect(leaveGuards()).toEqual([]);
	});

	test('the guard goes once the save fails', async () => {
		const put = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValue(put.promise);
		scheduleEdit(saved, changed, payload);
		expect(leaveGuards()).toHaveLength(1);

		put.reject(new ApiError('down', 500));
		await flush();

		expect(editFailureStates([saved])).toHaveLength(1);
		expect(leaveGuards()).toEqual([]);
	});

	test('an Undo guards the page while it saves and the guard goes once it lands', async () => {
		vi.mocked(expenseApi.updateExpense).mockResolvedValueOnce(changed);
		scheduleEdit(saved, changed, payload);
		await flush();
		expect(leaveGuards()).toEqual([]);

		const restore = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(restore.promise);
		undoEdit('e1');
		expect(leaveGuards()).toHaveLength(1);

		restore.resolve(saved);
		await flush();
		expect(expenseApi.updateExpense).toHaveBeenCalledTimes(2);
		expect(leaveGuards()).toEqual([]);
	});

	test('an Undo pressed while the edit is saving keeps the guard until both land', async () => {
		const edit = deferred();
		const restore = deferred();
		vi.mocked(expenseApi.updateExpense)
			.mockReturnValueOnce(edit.promise)
			.mockReturnValueOnce(restore.promise);
		scheduleEdit(saved, changed, payload);
		undoEdit('e1');

		edit.resolve(changed);
		await vi.waitFor(() => expect(expenseApi.updateExpense).toHaveBeenCalledTimes(2));
		expect(leaveGuards()).toHaveLength(1);

		restore.resolve(saved);
		await flush();
		expect(leaveGuards()).toEqual([]);
	});

	test('signing out before the PUT starts drops the guard and sends nothing', async () => {
		vi.mocked(expenseApi.updateExpense).mockReturnValue(deferred().promise);
		scheduleEdit(saved, changed, payload);
		expect(leaveGuards()).toHaveLength(1);

		authStore.clearUser();
		await flush();

		expect(leaveGuards()).toEqual([]);
		expect(expenseApi.updateExpense).not.toHaveBeenCalled();
	});

	test('signing out while the edit PUT is on its way keeps the guard until it lands, without sending the queued Undo', async () => {
		authStore.setUser({ id: 'u1' } as never);
		const edit = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(edit.promise);
		scheduleEdit(saved, changed, payload);
		await vi.waitFor(() => expect(expenseApi.updateExpense).toHaveBeenCalledTimes(1));
		undoEdit('e1');

		authStore.clearUser();
		expect(leaveGuards()).toHaveLength(1);
		expect(shownExpense(saved)).toEqual(saved);

		edit.resolve(changed);
		await flush();
		expect(leaveGuards()).toEqual([]);
		expect(expenseApi.updateExpense).toHaveBeenCalledTimes(1);
		expect(shownExpense(saved)).toEqual(saved);
	});

	test("switching account while an Undo PUT is on its way keeps the guard until it fails, without the old account's failure", async () => {
		authStore.setUser({ id: 'u1' } as never);
		vi.mocked(expenseApi.updateExpense).mockResolvedValueOnce(changed);
		scheduleEdit(saved, changed, payload);
		await flush();
		const restore = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValueOnce(restore.promise);
		undoEdit('e1');
		await vi.waitFor(() => expect(expenseApi.updateExpense).toHaveBeenCalledTimes(2));
		appStore.addNotification.mockClear();

		authStore.setUser({ id: 'u2' } as never);
		expect(leaveGuards()).toHaveLength(1);

		restore.reject(new ApiError('down', 500));
		await flush();
		expect(leaveGuards()).toEqual([]);
		expect(editFailureStates([saved])).toEqual([]);
		expect(appStore.addNotification).not.toHaveBeenCalled();
	});

	test('without a window an edit still saves, and the guard works once a window is back', async () => {
		vi.mocked(expenseApi.updateExpense).mockResolvedValue(changed);
		vi.stubGlobal('window', undefined);
		try {
			scheduleEdit(saved, changed, payload);
			await vi.waitFor(() => expect(expenseApi.updateExpense).toHaveBeenCalledTimes(1));
			await flush();
		} finally {
			vi.unstubAllGlobals();
		}
		expect(leaveGuards()).toEqual([]);

		const put = deferred();
		vi.mocked(expenseApi.updateExpense).mockReturnValue(put.promise);
		scheduleEdit(other, { ...other, amount: 70 }, payload);
		expect(leaveGuards()).toHaveLength(1);

		put.resolve({ ...other, amount: 70 });
		await flush();
	});
});
