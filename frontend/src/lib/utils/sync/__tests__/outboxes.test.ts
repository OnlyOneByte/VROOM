import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboxKind } from '../outboxes';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const updateVehicle = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { updateVehicle, getVehicle: vi.fn() }
}));
const deleteReminder = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { create: vi.fn(), update: vi.fn(), delete: deleteReminder, list: vi.fn() }
}));
const createReading = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/odometer-api.ts', () => ({
	odometerApi: { create: createReading, uploadPhoto: vi.fn(), update: vi.fn(), delete: vi.fn() }
}));
vi.mock('#lib/utils/read-cache.ts', () => ({ clearReadCache: vi.fn(async () => {}) }));

const AS = { headers: { 'X-Queued-For': 'user-a' } };

const STORED: Record<OutboxKind, { key: string; row: Record<string, unknown> }> = {
	expenses: {
		key: 'user-a',
		row: {
			id: 'x1',
			clientId: 'c1',
			vehicleId: 'car-1',
			tags: [],
			category: 'misc',
			amount: 12,
			date: '2026-11-10',
			timestamp: 0,
			synced: false,
			version: '3.0'
		}
	},
	readings: {
		key: 'odometer:user-a',
		row: {
			clientId: 'r1',
			vehicleId: 'car-1',
			odometer: 45210,
			recordedAt: '2026-11-10T12:00:00.000Z'
		}
	},
	reminders: {
		key: 'reminders:user-a',
		row: {
			kind: 'delete',
			clientId: 'm1',
			reminderId: 'rem-1',
			name: 'Oil',
			expectedUpdatedAt: 'v1'
		}
	},
	vehicles: {
		key: 'vehicles:user-a',
		row: {
			clientId: 'e1',
			vehicleId: 'car-1',
			name: 'Honda Fit',
			expectedUpdatedAt: 'v1',
			payload: { nickname: 'Daily' }
		}
	}
};

async function signIn(owner: string) {
	vi.resetModules();
	const { updateOutbox } = await import('#lib/utils/offline-outbox-db.ts');
	for (const { key, row } of Object.values(STORED)) await updateOutbox(key, () => [row]);
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const data = await import('../../device-data');
	const { OUTBOX_KINDS, emptyResult } = await import('../outboxes');
	const { outboxQueue } = await import('../outbox-queues');
	return { storage, data, updateOutbox, outboxQueue, OUTBOX_KINDS, emptyResult };
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	updateVehicle.mockResolvedValue({ id: 'car-1', nickname: 'Daily', updatedAt: 'v2' });
	deleteReminder.mockResolvedValue(undefined);
	createReading.mockResolvedValue({ id: 'entry-1', vehicleId: 'car-1' });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe('every offline outbox', () => {
	it('is covered by this test', async () => {
		const { OUTBOX_KINDS } = await signIn('user-a');
		expect([...OUTBOX_KINDS].sort()).toEqual(Object.keys(STORED).sort());
	});

	it('counts as unsynced and is removed with the unsynced items', async () => {
		const { data, updateOutbox, outboxQueue, OUTBOX_KINDS } = await signIn('user-a');
		expect(await data.countUnsyncedItems('user-a')).toBe(OUTBOX_KINDS.length);

		for (const kind of OUTBOX_KINDS) {
			expect(await (await outboxQueue(kind)).load('user-a')).toHaveLength(1);
		}

		await data.clearOfflineQueue('user-a');

		expect(await data.countUnsyncedItems('user-a')).toBe(0);
		for (const { key } of Object.values(STORED)) {
			expect(await updateOutbox(key, () => null)).toEqual([]);
		}
	});

	it('sends the items an earlier version queued on this device', async () => {
		const { storage, updateOutbox, outboxQueue, OUTBOX_KINDS, emptyResult } =
			await signIn('user-a');
		await import('../sync-manager');
		const saved = { id: 's1', clientId: 'c1', createdAt: 't', updatedAt: 't' };
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ success: true, data: saved }, { status: 201 }))
		);
		const run = { result: emptyResult(), skipConflicted: false, owner: 'user-a' };

		for (const kind of OUTBOX_KINDS) {
			expect(await (await outboxQueue(kind)).send(run)).toBe(true);
		}

		expect(run.result.synced).toBe(1);
		expect(storage.getPendingExpenses()).toEqual([]);

		expect(createReading).toHaveBeenCalledWith(
			'car-1',
			{ clientId: 'r1', odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z' },
			AS
		);
		expect(deleteReminder).toHaveBeenCalledWith('rem-1', 'v1', AS);
		expect(updateVehicle).toHaveBeenCalledWith(
			'car-1',
			{ nickname: 'Daily', expectedUpdatedAt: 'v1' },
			AS
		);
		for (const kind of OUTBOX_KINDS.filter(kind => kind !== 'expenses')) {
			expect(await updateOutbox(STORED[kind].key, () => null)).toEqual([]);
		}
	});

	it('sends no expenses for a run started before the account changed', async () => {
		const { storage, outboxQueue, emptyResult } = await signIn('user-a');
		await import('../sync-manager');
		const fetch = vi.fn(async () => Response.json({ success: true, data: {} }, { status: 201 }));
		vi.stubGlobal('fetch', fetch);
		const run = { result: emptyResult(), skipConflicted: false, owner: 'user-b' };

		expect(await (await outboxQueue('expenses')).send(run)).toBe(true);

		expect(fetch).not.toHaveBeenCalled();
		expect(run.result.synced).toBe(0);
		expect(storage.getPendingExpenses()).toHaveLength(1);
	});
});
