import { afterEach, describe, expect, it } from 'vitest';
import type { Expense } from '#lib/types/index.ts';
import { offlineChangeQueue } from '#lib/stores/offline.svelte.ts';
import type { OfflineExpenseChange } from '#lib/utils/sync/expense-outbox.ts';
import { offlineEditChanges } from '#lib/components/expenses/form/offline-expense.ts';
import {
	isQueuedForDelete,
	queuedChangeStates,
	queuedListChanges,
	rememberDeliveredChange,
	withQueuedEdit
} from '../queued-changes';

const expense = (over: Partial<Expense> = {}): Expense =>
	({
		id: 'exp-1',
		vehicleId: 'v1',
		userId: 'u1',
		tags: [],
		category: 'maintenance',
		amount: 89.99,
		date: '2024-03-10T12:00:00.000Z',
		description: 'Oil change',
		createdAt: '2024-03-10T12:00:00.000Z',
		updatedAt: '2024-03-10T12:00:00.000Z',
		...over
	}) as Expense;

const change = (over: Partial<OfflineExpenseChange> = {}): OfflineExpenseChange => ({
	kind: 'update',
	id: 'change-1',
	serverId: 'exp-1',
	vehicleId: 'v1',
	baseUpdatedAt: '2024-03-10T12:00:00.000Z',
	changes: { amount: 120 },
	timestamp: 1,
	...over
});

afterEach(() => {
	offlineChangeQueue.current = [];
});

describe('showing queued changes on a list', () => {
	it('shows a queued edit with its new values and an Unsynced state that keeps the row actions', () => {
		offlineChangeQueue.current = [change({ changes: { amount: 120, description: null } })];

		const shown = withQueuedEdit(expense());

		expect(shown.amount).toBe(120);
		expect(shown.description).toBeUndefined();
		expect(queuedChangeStates([shown])).toEqual([
			['exp-1', { status: 'saving', kind: 'edit', actionable: true }]
		]);
	});

	it('shows a refused edit as failed, with the change id for Retry', () => {
		offlineChangeQueue.current = [change({ needsAttention: true, attentionReason: 'Too large' })];

		expect(queuedChangeStates([expense()])).toEqual([
			['exp-1', { status: 'failed', kind: 'edit', error: 'Too large', changeId: 'change-1' }]
		]);
	});

	it('hides an expense with a queued delete', () => {
		offlineChangeQueue.current = [change({ kind: 'delete', changes: undefined })];

		expect(isQueuedForDelete(expense())).toBe(true);
		expect(isQueuedForDelete(expense({ id: 'exp-2' }))).toBe(false);
	});

	it('shows a refused delete again, as Not deleted with the change id for Retry', () => {
		offlineChangeQueue.current = [
			change({ kind: 'delete', changes: undefined, needsAttention: true, attentionReason: 'No' })
		];

		expect(isQueuedForDelete(expense())).toBe(false);
		expect(queuedChangeStates([expense()])).toEqual([
			['exp-1', { status: 'failed', kind: 'delete', error: 'No', changeId: 'change-1' }]
		]);
	});

	it('keeps showing a delivered edit until the list holds the saved version', () => {
		const sent = change({ serverId: 'exp-3', changes: { amount: 55 } });
		rememberDeliveredChange(sent, '2024-03-11T00:00:00.000Z');

		expect(withQueuedEdit(expense({ id: 'exp-3' })).amount).toBe(55);
		const saved = expense({ id: 'exp-3', amount: 55, updatedAt: '2024-03-11T00:00:00.000Z' });
		expect(withQueuedEdit({ ...saved, amount: 60 }).amount).toBe(60);
	});

	it('measures a queued edit from the row as shown, so an online edit in flight is counted once', () => {
		offlineChangeQueue.current = [change({ changes: { amount: 120 } })];
		const onlineEdit = (row: Expense) => ({ ...row, amount: 100 });

		const { edited, deleted } = queuedListChanges([expense()], onlineEdit);

		expect(deleted).toEqual([]);
		expect(edited.map(({ was, now }) => [was.amount, now.amount])).toEqual([[100, 120]]);
	});

	it('measures a queued delete from the row as shown, and gives it no edit', () => {
		offlineChangeQueue.current = [change({ kind: 'delete', changes: undefined })];
		const onlineEdit = (row: Expense) => ({ ...row, amount: 100 });

		const { edited, deleted } = queuedListChanges([expense()], onlineEdit);

		expect(edited).toEqual([]);
		expect(deleted.map(row => row.amount)).toEqual([100]);
	});

	it('keeps hiding a delivered delete', () => {
		rememberDeliveredChange(change({ kind: 'delete', serverId: 'exp-4' }), undefined);

		expect(isQueuedForDelete(expense({ id: 'exp-4' }))).toBe(true);
	});
});

describe('what an offline edit queues', () => {
	const parsed = (over: Record<string, unknown> = {}) => ({
		vehicleId: 'v1',
		tags: [],
		category: 'maintenance',
		amount: 89.99,
		date: '2024-03-10T12:00:00.000Z',
		description: 'Oil change',
		...over
	});

	it('queues only the fields that changed', () => {
		expect(offlineEditChanges(expense(), parsed({ amount: 120, currency: 'USD' }))).toEqual({
			amount: 120,
			currency: 'USD'
		});
	});

	it('treats a date given as a day as the same date', () => {
		expect(offlineEditChanges(expense(), parsed({ date: '2024-03-10T12:00:00Z' }))).toEqual({});
	});

	it('clears a description that was emptied', () => {
		expect(offlineEditChanges(expense(), parsed({ description: undefined }))).toEqual({
			description: null
		});
	});

	it('sends only the measurement the form shows', () => {
		const ev = expense({ category: 'fuel', fuelType: 'electric', charge: 30 });
		const changes = offlineEditChanges(
			ev,
			parsed({ category: 'fuel', fuelType: 'electric', charge: 35 })
		);

		expect(changes).toEqual({ charge: 35 });
		expect(changes).not.toHaveProperty('volume');
	});
});
