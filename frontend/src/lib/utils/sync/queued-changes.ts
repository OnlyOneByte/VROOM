import { SvelteMap } from 'svelte/reactivity';
import { offlineChangeQueue } from '#lib/stores/offline.svelte.ts';
import { m } from '#lib/paraglide/messages.js';
import { applyExpenseChanges } from '#lib/utils/expense-changes.ts';
import type {
	ExpenseChanges,
	OfflineExpenseChange,
	SyncedExpenseRef
} from '#lib/utils/sync/expense-outbox.ts';
import type { Expense } from '#lib/types/index.ts';
import type { PendingRowState } from './pending-rows';

interface DeliveredChange {
	kind: OfflineExpenseChange['kind'];
	changes: ExpenseChanges;
	updatedAt: string | undefined;
}

const seenExpenses = new Map<string, Expense>();
const delivered = new SvelteMap<string, DeliveredChange>();

function queuedChangeFor(expenseId: string): OfflineExpenseChange | undefined {
	return offlineChangeQueue.current.find(change => change.serverId === expenseId);
}

function deliveredAfter(expense: Pick<Expense, 'id' | 'updatedAt'>): DeliveredChange | undefined {
	const sent = delivered.get(expense.id);
	if (!sent) return undefined;
	if (sent.kind === 'update' && sent.updatedAt && expense.updatedAt >= sent.updatedAt) {
		return undefined;
	}
	return sent;
}

export function rememberDeliveredChange(
	change: OfflineExpenseChange,
	updatedAt: string | undefined
): void {
	if (!change.serverId) return;
	delivered.set(change.serverId, { kind: change.kind, changes: change.changes ?? {}, updatedAt });
}

export function isQueuedForDelete(expense: Pick<Expense, 'id' | 'updatedAt'>): boolean {
	const queued = queuedChangeFor(expense.id);
	if (queued) return queued.kind === 'delete' && !queued.needsAttention;
	return deliveredAfter(expense)?.kind === 'delete';
}

export function withQueuedEdit<T extends Expense>(expense: T): T {
	const sent = deliveredAfter(expense);
	const sentView = sent?.kind === 'update' ? applyExpenseChanges(expense, sent.changes) : expense;
	const change = queuedChangeFor(expense.id);
	if (change?.kind !== 'update' || !change.changes) return sentView;
	return applyExpenseChanges(sentView, change.changes);
}

export function queuedListChanges<T extends Expense>(
	rows: readonly T[],
	shown: (row: T) => T
): { deleted: T[]; edited: { was: T; now: T }[] } {
	const deleted: T[] = [];
	const edited: { was: T; now: T }[] = [];
	for (const row of rows) {
		const was = shown(row);
		if (isQueuedForDelete(row)) {
			deleted.push(was);
			continue;
		}
		const now = withQueuedEdit(was);
		if (now !== was) edited.push({ was, now });
	}
	return { deleted, edited };
}

export function queuedChangeStates(expenses: readonly Expense[]): [string, PendingRowState][] {
	return expenses.flatMap((expense): [string, PendingRowState][] => {
		const change = queuedChangeFor(expense.id);
		if (change?.kind === 'delete' && change.needsAttention) {
			const error = change.attentionReason ?? m.exp_needs_attention();
			return [[expense.id, { status: 'failed', kind: 'delete', error, changeId: change.id }]];
		}
		if (change?.kind !== 'update') return [];
		const error = change.needsAttention
			? (change.attentionReason ?? m.exp_needs_attention())
			: change.lastError;
		const state: PendingRowState = error
			? { status: 'failed', kind: 'edit', error, changeId: change.id }
			: { status: 'saving', kind: 'edit', actionable: true };
		return [[expense.id, state]];
	});
}

let seenFor = 0;

export function seenAccount(): number {
	return seenFor;
}

export function rememberSeenExpenses(expenses: readonly Expense[], requestedFor = seenFor): void {
	if (requestedFor !== seenFor) return;
	for (const expense of expenses) seenExpenses.set(expense.id, expense);
}

export function seenExpense(expenseId: string): Expense | undefined {
	return seenExpenses.get(expenseId);
}

interface ListedPage {
	key: string;
	rows: Expense[];
	totalCount: number;
}

let lastListedPage: ListedPage | null = null;

export function rememberListedPage(page: ListedPage, requestedFor = seenFor): void {
	if (requestedFor === seenFor) lastListedPage = page;
}

export function listedPage(key: string): ListedPage | null {
	return lastListedPage?.key === key ? lastListedPage : null;
}

export function forgetSeenExpenses(): void {
	seenFor++;
	seenExpenses.clear();
	delivered.clear();
	lastListedPage = null;
}

export function syncedExpenseRef(expense: Expense): SyncedExpenseRef {
	return { serverId: expense.id, vehicleId: expense.vehicleId, updatedAt: expense.updatedAt };
}
