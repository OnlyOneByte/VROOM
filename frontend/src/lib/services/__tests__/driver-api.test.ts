import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '#lib/utils/error-handling.ts';

vi.mock('../api-client', () => ({
	apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn() }
}));

const { apiClient } = await import('../api-client');
const { driverApi } = await import('../driver-api');

const get = vi.mocked(apiClient.get);
const post = vi.mocked(apiClient.post);
const put = vi.mocked(apiClient.put);
const patch = vi.mocked(apiClient.patch);

const PERIOD = {
	from: new Date('2026-01-01T00:00:00.000Z'),
	to: new Date('2026-03-31T23:59:59.000Z')
};
const PERIOD_QUERY = '?from=2026-01-01T00%3A00%3A00.000Z&to=2026-03-31T23%3A59%3A59.000Z';

beforeEach(() => {
	vi.clearAllMocks();
});

const reads = [
	['list', () => driverApi.list('car-1'), '/vehicles/car-1/drivers'],
	['stats', () => driverApi.stats('car-1', PERIOD), `/vehicles/car-1/drivers/stats${PERIOD_QUERY}`],
	[
		'balances',
		() => driverApi.balances('car-1', PERIOD),
		`/vehicles/car-1/drivers/balances${PERIOD_QUERY}`
	]
] as const;

describe.each(reads)('%s', (_name, call, path) => {
	it('reads this car, for the period asked, and returns what the server sent', async () => {
		get.mockResolvedValue({ ok: true });

		await expect(call()).resolves.toEqual({ ok: true });
		expect(get).toHaveBeenCalledExactlyOnceWith(path);
	});

	it.each([403, 404])(
		'a %s (not shared with you, or gone) is "nothing to show", not an error',
		async status => {
			get.mockRejectedValue(new ApiError('not available', status));

			await expect(call()).resolves.toBeNull();
		}
	);

	it.each([401, 422])('a %s is passed on, not taken for "nothing to show"', async status => {
		const failure = new ApiError('refused', status);
		get.mockRejectedValue(failure);

		await expect(call()).rejects.toBe(failure);
	});

	it('any other failure is passed on, so the caller can show it', async () => {
		const failure = new ApiError('database is locked', 500);
		get.mockRejectedValue(failure);

		await expect(call()).rejects.toBe(failure);
	});

	it('a network failure is passed on too', async () => {
		const offline = new TypeError('Failed to fetch');
		get.mockRejectedValue(offline);

		await expect(call()).rejects.toBe(offline);
	});
});

describe('changes to a car’s drivers and splitting', () => {
	it('rules reads and setRules replaces the split rules of this car', async () => {
		const saved = { running: { kind: 'distance' }, ownership: { kind: 'payer' } } as const;
		const next = { running: { kind: 'equal' }, ownership: { kind: 'payer' } } as const;
		const stored = { running: { kind: 'equal' }, ownership: { kind: 'fixed', shares: { a: 100 } } };
		get.mockResolvedValue(saved);
		put.mockResolvedValue(stored);

		await expect(driverApi.rules('car-1')).resolves.toEqual(saved);
		await expect(driverApi.setRules('car-1', next)).resolves.toEqual(stored);

		expect(get).toHaveBeenCalledWith('/vehicles/car-1/drivers/rules');
		expect(put).toHaveBeenCalledWith('/vehicles/car-1/drivers/rules', next);
	});

	it('a failure to read the rules is not swallowed', async () => {
		get.mockRejectedValue(new ApiError('not available', 404));

		await expect(driverApi.rules('car-1')).rejects.toThrow('not available');
	});

	it.each([true, false])(
		'setCarShare(%s) turns car sharing on or off for this car',
		async enabled => {
			put.mockResolvedValue({ drivers: [] });

			await driverApi.setCarShare('car-1', enabled);

			expect(put).toHaveBeenCalledExactlyOnceWith('/vehicles/car-1/car-share', { enabled });
		}
	);

	it('addGuest creates a named guest driver on this car', async () => {
		post.mockResolvedValue({ id: 'g1', name: 'Sam' });

		await expect(driverApi.addGuest('car-1', 'Sam')).resolves.toEqual({ id: 'g1', name: 'Sam' });
		expect(post).toHaveBeenCalledExactlyOnceWith('/vehicles/car-1/drivers', { name: 'Sam' });
	});

	it.each([[{ archived: true }], [{ name: 'Sammy' }]])(
		'update sends only the given changes for that driver: %o',
		async changes => {
			patch.mockResolvedValue({ id: 'g1', ...changes });

			await driverApi.update('car-1', 'g1', changes);

			expect(patch).toHaveBeenCalledExactlyOnceWith('/vehicles/car-1/drivers/g1', changes);
		}
	);
});

describe('backfilling who paid for past expenses', () => {
	const request = { driverId: 'g1', from: '2026-01-01', to: '2026-01-31' };

	it('previewBackfill only previews, and backfill applies, the same request', async () => {
		post.mockResolvedValueOnce({ matched: 3 }).mockResolvedValueOnce({ matched: 3, batchId: 'b1' });

		await expect(driverApi.previewBackfill('car-1', request as never)).resolves.toEqual({
			matched: 3
		});
		await expect(driverApi.backfill('car-1', request as never)).resolves.toEqual({
			matched: 3,
			batchId: 'b1'
		});

		expect(post.mock.calls).toEqual([
			['/vehicles/car-1/drivers/backfill/preview', request],
			['/vehicles/car-1/drivers/backfill', request]
		]);
	});

	it('backfills lists past batches and undoBackfill reverts exactly the one asked', async () => {
		get.mockResolvedValue([{ id: 'b1' }]);
		post.mockResolvedValue({ reverted: 3 });

		await expect(driverApi.backfills('car-1')).resolves.toEqual([{ id: 'b1' }]);
		await expect(driverApi.undoBackfill('car-1', 'b1')).resolves.toEqual({ reverted: 3 });

		expect(get).toHaveBeenCalledWith('/vehicles/car-1/drivers/backfill');
		expect(post).toHaveBeenCalledExactlyOnceWith('/vehicles/car-1/drivers/backfill/b1/undo');
	});
});
