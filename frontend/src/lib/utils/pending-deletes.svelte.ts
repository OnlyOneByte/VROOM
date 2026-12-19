import { SvelteMap } from 'svelte/reactivity';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { Expense, VehicleType } from '#lib/types/index.ts';
import {
	NetworkError,
	isForbiddenError,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import {
	REFRESH_AFTER_DELETE_FAILED,
	deleteExpenseRecord
} from '#lib/components/expenses/expenses-table/expense-table-actions.ts';
import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
import { expenseName } from '#lib/components/expenses/expense-delete-copy.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { syncedExpenseRef } from '#lib/utils/sync/queued-changes.ts';
import { withSyncManager } from '#lib/utils/sync/sync-loader.ts';
import { authStore, onSignOut } from '#lib/stores/auth.svelte.ts';

export const UNDO_WINDOW_MS = 8000;

export const QUEUED_DELETE_MESSAGE =
	"You're offline, so the delete will sync when you're back online.";

type Status = 'waiting' | 'sending' | 'deleted' | 'failed';

interface PendingDelete {
	expense: Expense;
	vehicleType?: VehicleType | undefined;
	status: Status;
	error?: string;
	forbidden?: boolean;
	timer?: ReturnType<typeof setTimeout>;
	deletedAt?: number;
	onDeleted?: (() => Promise<void> | void) | undefined;
}

const keyOf = (expense: Pick<Expense, 'id' | 'groupId'>) => expense.groupId ?? expense.id;
const toastId = (key: string) => `expense-delete-${key}`;

const deletes = new SvelteMap<string, PendingDelete>();
let owner: string | undefined;
let epoch = 0;

function account(): number {
	const id = authStore.user?.id;
	if (id !== owner) {
		resetPendingDeletes();
		owner = id;
		epoch++;
	}
	return epoch;
}

onSignOut(() => {
	resetPendingDeletes();
	owner = undefined;
	epoch++;
});

function update(key: string, change: Partial<PendingDelete>): void {
	const entry = deletes.get(key);
	if (entry) deletes.set(key, { ...entry, ...change });
}

function canQueueOffline(expense: Expense, error?: unknown): boolean {
	if (expense.groupId) return false;
	return error === undefined ? !onlineStatus.current : error instanceof NetworkError;
}

async function queueOffline(key: string, expense: Expense, at: number): Promise<boolean> {
	const madeBy = authStore.user?.id ?? null;
	const queued = await import('#lib/utils/sync/expense-outbox.ts').then(
		({ queueExpenseDelete }) =>
			account() === at && queueExpenseDelete(syncedExpenseRef(expense), madeBy),
		() => false
	);
	if (account() !== at) return true;
	if (!queued) return false;
	deletes.delete(key);
	appStore.addNotification({ type: 'info', message: QUEUED_DELETE_MESSAGE });
	withSyncManager(manager => manager.requestAutoSync());
	return true;
}

async function send(key: string): Promise<void> {
	const at = account();
	const entry = deletes.get(key);
	if (!entry) return;
	clearTimeout(entry.timer);
	appStore.dismissToast(toastId(key));
	update(key, { status: 'sending', timer: undefined });
	if (canQueueOffline(entry.expense) && (await queueOffline(key, entry.expense, at))) return;
	try {
		await deleteExpenseRecord(entry.expense);
	} catch (error) {
		if (account() !== at) return;
		if (canQueueOffline(entry.expense, error) && (await queueOffline(key, entry.expense, at))) {
			return;
		}
		const reason = userFacingErrorMessage(error);
		const forbidden = isForbiddenError(error);
		update(key, { status: 'failed', error: reason, forbidden });
		appStore.addNotification({
			type: 'error',
			message: `Couldn’t delete “${expenseName(entry.expense, entry.vehicleType)}”`,
			description: reason,
			toastId: toastId(key),
			duration: Number.POSITIVE_INFINITY,
			...(!forbidden && { action: { label: 'Retry', onClick: () => retryDelete(key) } })
		});
		return;
	}
	if (account() !== at) return;
	update(key, { status: 'deleted', deletedAt: Date.now() });
	try {
		await entry.onDeleted?.();
	} catch {
		appStore.addNotification({ type: 'warning', message: REFRESH_AFTER_DELETE_FAILED });
	}
}

function sendWaitingDeletes(): void {
	for (const [key, entry] of deletes) {
		if (entry.status === 'waiting') void send(key);
	}
}

let listening = false;

function sendOnLeave(): void {
	if (listening || typeof window === 'undefined') return;
	listening = true;
	window.addEventListener('pagehide', sendWaitingDeletes);
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') sendWaitingDeletes();
	});
}

export function scheduleDelete(
	expense: Expense,
	onDeleted?: () => Promise<void> | void,
	vehicleType?: VehicleType
): void {
	sendOnLeave();
	account();
	const key = keyOf(expense);
	const existing = deletes.get(key);
	if (existing && existing.status !== 'failed') return;
	if (existing) appStore.dismissToast(toastId(key));
	deletes.set(key, {
		expense,
		vehicleType,
		status: 'waiting',
		onDeleted,
		timer: setTimeout(() => void send(key), UNDO_WINDOW_MS)
	});
	appStore.addNotification({
		type: 'success',
		message: `Deleted “${expenseName(expense, vehicleType)}”`,
		toastId: toastId(key),
		duration: UNDO_WINDOW_MS,
		action: { label: 'Undo', onClick: () => undoDelete(key) }
	});
}

export function undoDelete(key: string): void {
	const entry = deletes.get(key);
	if (entry?.status !== 'waiting') return;
	clearTimeout(entry.timer);
	deletes.delete(key);
	appStore.dismissToast(toastId(key));
}

export function retryDelete(key: string): void {
	if (deletes.get(key)?.status !== 'failed') return;
	appStore.dismissToast(toastId(key));
	void send(key);
}

export function isDeleteHidden(expense: Pick<Expense, 'id' | 'groupId'>): boolean {
	const status = deletes.get(keyOf(expense))?.status;
	return status !== undefined && status !== 'failed';
}

export function hiddenSplitGroups(): { groupId: string; deletedAt?: number }[] {
	return [...deletes.values()].flatMap(({ expense, status, deletedAt }) =>
		expense.groupId && status !== 'failed'
			? [{ groupId: expense.groupId, ...(deletedAt !== undefined && { deletedAt }) }]
			: []
	);
}

export function deleteFailureStates(expenses: readonly Expense[]): [string, PendingRowState][] {
	const states: [string, PendingRowState][] = [];
	for (const expense of expenses) {
		const entry = deletes.get(keyOf(expense));
		if (entry?.status === 'failed') {
			states.push([
				expense.id,
				{
					status: 'failed',
					kind: 'delete',
					error: entry.error ?? '',
					...(entry.forbidden && { editable: false })
				}
			]);
		}
	}
	return states;
}

export function resetPendingDeletes(): void {
	for (const entry of deletes.values()) clearTimeout(entry.timer);
	deletes.clear();
}
