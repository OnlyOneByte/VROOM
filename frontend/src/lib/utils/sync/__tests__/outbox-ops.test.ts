import { describe, expect, it, vi } from 'vitest';
import type { OfflineExpense, OfflineExpenseChange } from '#lib/utils/sync/expense-outbox.ts';
import { handleOp, inSendOrder, toOutboxOp, type OutboxHandlers } from '../outbox-ops';

const create: OfflineExpense = {
	id: 'offline_1',
	clientId: 'cid-1',
	vehicleId: 'vehicle-1',
	tags: [],
	category: 'misc',
	amount: 12,
	date: '2024-01-01',
	timestamp: 1,
	synced: false,
	version: '3.0'
};

const update: OfflineExpenseChange = {
	kind: 'update',
	id: 'change_1',
	vehicleId: 'vehicle-1',
	serverId: 'server-1',
	baseUpdatedAt: '2024-01-02T00:00:00.000Z',
	changes: { amount: 20 },
	timestamp: 2
};

const parkedDelete: OfflineExpenseChange = {
	kind: 'delete',
	id: 'change_2',
	vehicleId: 'vehicle-1',
	serverId: 'server-2',
	timestamp: 3,
	needsAttention: true,
	attentionReason: 'refused',
	lastError: 'refused'
};

describe('the outbox op view', () => {
	it('reads each stored row as a typed op without changing the row', () => {
		const before = structuredClone([create, update, parkedDelete]);

		expect(toOutboxOp(create)).toEqual({
			kind: 'expense.create',
			clientId: 'cid-1',
			payload: create
		});
		expect(toOutboxOp(update)).toEqual({
			kind: 'expense.update',
			clientId: 'change_1',
			payload: update,
			expectedRevision: '2024-01-02T00:00:00.000Z'
		});
		expect(toOutboxOp(parkedDelete)).toEqual({
			kind: 'expense.delete',
			clientId: 'change_2',
			payload: parkedDelete,
			attention: { parked: true, reason: 'refused', lastError: 'refused' }
		});
		expect([create, update, parkedDelete]).toEqual(before);
	});

	it('falls back to the entry id for an old create with no client key', () => {
		const { clientId: _none, ...legacy } = create;
		expect(toOutboxOp(legacy).clientId).toBe('offline_1');
	});

	it('marks an entry that failed but is not parked', () => {
		expect(toOutboxOp({ ...create, lastError: 'offline' }).attention).toEqual({
			parked: false,
			lastError: 'offline'
		});
	});

	it('sends creates, then updates, then deletes, keeping queue order within a kind', () => {
		const later = { ...update, id: 'change_3' };
		const ops = [parkedDelete, later, create, update].map(entry => toOutboxOp(entry));

		expect(inSendOrder(ops).map(op => op.clientId)).toEqual([
			'cid-1',
			'change_3',
			'change_1',
			'change_2'
		]);
	});

	it('hands each op to the handler for its kind', async () => {
		const handlers: OutboxHandlers<'expense.update' | 'expense.delete', string> = {
			'expense.update': vi.fn(async op => `updated ${op.payload.serverId}`),
			'expense.delete': vi.fn(async op => `deleted ${op.payload.serverId}`)
		};

		expect(await handleOp(handlers, toOutboxOp(update))).toBe('updated server-1');
		expect(await handleOp(handlers, toOutboxOp(parkedDelete))).toBe('deleted server-2');
		expect(handlers['expense.update']).toHaveBeenCalledTimes(1);
		expect(handlers['expense.delete']).toHaveBeenCalledTimes(1);
	});
});
