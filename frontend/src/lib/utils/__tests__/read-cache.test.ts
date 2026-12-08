import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearReadCache,
	isCachedRead,
	keepRead,
	loadRead,
	MAX_CACHED_READ_CHARS,
	MAX_CACHED_READS,
	MAX_CACHED_READS_TOTAL_CHARS,
	saveRead
} from '../read-cache';

beforeEach(() => {
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});

describe('isCachedRead', () => {
	it.each([
		'/vehicles?include=shared&timeZone=UTC',
		'/expenses?limit=20&offset=0',
		'/expenses/count',
		'/expenses/summary?period=30d',
		'/expenses/monthly-totals',
		'/reminders',
		'/reminders/recurring-cost',
		'/reminders/notifications',
		'/vehicles/v1?timeZone=UTC',
		'/vehicles/v1/stats?period=1y',
		'/insurance/vehicles/v1/policies',
		'/financing/vehicles/v1/financing',
		'/financing/f1/payments',
		'/odometer/v1?limit=20&offset=0',
		'/odometer/v1/history?limit=20',
		'/insurance',
		'/trips?limit=100',
		'/trips/summary',
		'/shares/received',
		'/shares/notifications',
		'/analytics/query?metric=cost',
		'/analytics/query/items?bucket=2026-01',
		'/analytics/summary?startDate=2026-01-01',
		'/analytics/fuel-efficiency?vehicleId=v1',
		'/analytics/vehicle-tco?vehicleId=v1',
		'/analytics/insights',
		'/settings'
	])('keeps %s', url => {
		expect(isCachedRead(url)).toBe(true);
	});

	it.each([
		'/auth/me',
		'/expenses/abc123',
		'/expenses/export',
		'/vehicles/v1/photos',
		'/trips/t1/checkins',
		'/vehicles/v1/drivers',
		'/vehicles/v1/people',
		'/vehicles/../admin',
		'/odometer/entry/e1',
		'/financing/f1/payment-amount',
		'/insurance/p1/claims',
		'/reminders/r1/expenses',
		'/auth/sessions',
		'/auth/events',
		'/analytics/export',
		'/sync/backups/providers',
		'/providers',
		'/admin/users'
	])('never keeps %s', url => {
		expect(isCachedRead(url)).toBe(false);
	});
});

describe('saved reads', () => {
	it('returns the body saved for that account and URL', async () => {
		await saveRead('user-a', '/expenses/count', { expenseCount: 3 });

		const saved = await loadRead('user-a', '/expenses/count');

		expect(saved?.body).toEqual({ expenseCount: 3 });
		expect(saved?.savedAt).toBeTypeOf('number');
	});

	it('keeps each account apart', async () => {
		await saveRead('user-a', '/vehicles', ['a']);

		expect(await loadRead('user-b', '/vehicles')).toBeUndefined();
	});

	it('clears one account without touching another', async () => {
		await saveRead('user-a', '/vehicles', ['a']);
		await saveRead('user-a', '/settings', { a: 1 });
		await saveRead('user-b', '/vehicles', ['b']);

		await clearReadCache('user-a');

		expect(await loadRead('user-a', '/vehicles')).toBeUndefined();
		expect(await loadRead('user-a', '/settings')).toBeUndefined();
		expect((await loadRead('user-b', '/vehicles'))?.body).toEqual(['b']);
	});

	it('drops the oldest reads past the cap', async () => {
		let now = 1_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now++);
		try {
			for (let i = 0; i <= MAX_CACHED_READS; i++) {
				await saveRead('user-a', `/expenses?offset=${i}`, i);
			}
		} finally {
			vi.restoreAllMocks();
		}

		expect(await loadRead('user-a', '/expenses?offset=0')).toBeUndefined();
		expect((await loadRead('user-a', '/expenses?offset=1'))?.body).toBe(1);
		expect((await loadRead('user-a', `/expenses?offset=${MAX_CACHED_READS}`))?.body).toBe(
			MAX_CACHED_READS
		);
	});

	it('skips a body too large to keep, and keeps one at the limit', async () => {
		const overhead = JSON.stringify('').length;
		const atLimit = 'x'.repeat(MAX_CACHED_READ_CHARS - overhead);

		await keepRead('user-a', '/trips', `${atLimit}x`);
		expect(await loadRead('user-a', '/trips')).toBeUndefined();

		await keepRead('user-a', '/trips', atLimit);
		expect((await loadRead('user-a', '/trips'))?.body).toBe(atLimit);
	});

	it('forgets the older copy when a newer response is too large to keep', async () => {
		await keepRead('user-a', '/trips', ['old']);
		await keepRead('user-b', '/trips', ['other account']);

		await keepRead('user-a', '/trips', 'x'.repeat(MAX_CACHED_READ_CHARS));

		expect(await loadRead('user-a', '/trips')).toBeUndefined();
		expect((await loadRead('user-b', '/trips'))?.body).toEqual(['other account']);
	});

	it('drops the oldest reads once their total size passes the limit', async () => {
		const body = 'x'.repeat(MAX_CACHED_READ_CHARS - 2);
		const fit = Math.floor(MAX_CACHED_READS_TOTAL_CHARS / MAX_CACHED_READ_CHARS);
		let now = 1_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now++);
		try {
			for (let i = 0; i <= fit; i++) await keepRead('user-a', `/trips?offset=${i}`, body);
		} finally {
			vi.restoreAllMocks();
		}

		expect(await loadRead('user-a', '/trips?offset=0')).toBeUndefined();
		expect((await loadRead('user-a', '/trips?offset=1'))?.body).toBe(body);
		expect((await loadRead('user-a', `/trips?offset=${fit}`))?.body).toBe(body);
	});

	it('starts clean when upgrading from the first version of the cache', async () => {
		await new Promise<void>((resolve, reject) => {
			const open = indexedDB.open('vroom_read_cache', 1);
			open.onupgradeneeded = () => {
				const store = open.result.createObjectStore('reads');
				store.createIndex('savedAt', 'savedAt');
				store.put({ savedAt: 1, body: ['old'] }, ['user-a', '/vehicles']);
			};
			open.onsuccess = () => {
				open.result.close();
				resolve();
			};
			open.onerror = () => reject(open.error);
		});

		expect(await loadRead('user-a', '/vehicles')).toBeUndefined();
		await saveRead('user-a', '/vehicles', ['new']);
		expect((await loadRead('user-a', '/vehicles'))?.body).toEqual(['new']);
	});
});
