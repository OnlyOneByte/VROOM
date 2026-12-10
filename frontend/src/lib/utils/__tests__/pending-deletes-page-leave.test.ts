import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Expense } from '#lib/types/index.ts';

const appStore = vi.hoisted(() => ({ addNotification: vi.fn(), dismissToast: vi.fn() }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { deleteExpense: vi.fn(), deleteSplitExpense: vi.fn() }
}));

import { expenseApi } from '#lib/services/expense-api.ts';
import {
	UNDO_WINDOW_MS,
	isDeleteHidden,
	resetPendingDeletes,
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

type Visibility = Document['visibilityState'];

let visibility: Visibility = 'visible';

function hideTab(state: Visibility): void {
	visibility = state;
	document.dispatchEvent(new Event('visibilitychange'));
}

let onPageHide: () => void = () => {
	throw new Error('no pagehide listener');
};

function closePage(): void {
	onPageHide();
}

function undo(): void {
	const [notice] = appStore.addNotification.mock.calls.at(-1) as [
		{ action: { onClick: () => void } }
	];
	notice.action.onClick();
}

describe('leaving the app inside the Undo window', () => {
	beforeAll(() => {
		vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
		scheduleDelete(expense({ id: 'first' }));
		const call = vi
			.mocked(window.addEventListener)
			.mock.calls.find(([name]) => name === 'pagehide');
		onPageHide = call?.[1] as () => void;
		resetPendingDeletes();
	});
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		vi.mocked(expenseApi.deleteExpense).mockResolvedValue(undefined);
		vi.mocked(expenseApi.deleteSplitExpense).mockResolvedValue(undefined);
	});
	afterEach(() => {
		visibility = 'visible';
		resetPendingDeletes();
		vi.useRealTimers();
	});

	test('closing the page sends the waiting delete at once, in a request that outlives the page', async () => {
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(1000);

		closePage();
		await vi.advanceTimersByTimeAsync(0);

		expect(expenseApi.deleteExpense).toHaveBeenCalledExactlyOnceWith('e1', { keepalive: true });
		expect(appStore.dismissToast).toHaveBeenCalledWith('expense-delete-e1');
		expect(isDeleteHidden(expense())).toBe(true);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(expenseApi.deleteExpense).toHaveBeenCalledOnce();
	});

	test('switching away from the app sends it too, and only once when the page then closes', async () => {
		scheduleDelete(expense({ groupId: 'g' }));

		hideTab('visible');
		await vi.advanceTimersByTimeAsync(0);
		expect(expenseApi.deleteSplitExpense).not.toHaveBeenCalled();

		hideTab('hidden');
		await vi.advanceTimersByTimeAsync(0);
		expect(expenseApi.deleteSplitExpense).toHaveBeenCalledExactlyOnceWith('g', {
			keepalive: true
		});
		expect(appStore.dismissToast).toHaveBeenCalledWith('expense-delete-g');

		closePage();
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		expect(expenseApi.deleteSplitExpense).toHaveBeenCalledOnce();
	});

	test('a delete the 8 s timer sends also outlives the page', async () => {
		scheduleDelete(expense());
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);

		expect(expenseApi.deleteExpense).toHaveBeenCalledExactlyOnceWith('e1', { keepalive: true });
	});

	test('an undone delete is not sent when the page goes away', async () => {
		scheduleDelete(expense());
		undo();

		hideTab('hidden');
		closePage();
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS + 100);

		expect(expenseApi.deleteExpense).not.toHaveBeenCalled();
	});
});
