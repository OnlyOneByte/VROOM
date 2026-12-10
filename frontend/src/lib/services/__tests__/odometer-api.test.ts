import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError } from '#lib/utils/error-handling.ts';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const del = vi.fn();
const getPaginated = vi.fn();
vi.mock('../api-client', async importOriginal => ({
	...(await importOriginal<typeof import('../api-client')>()),
	apiClient: { get, post, put, delete: del, getPaginated }
}));

vi.mock('../analytics-api', () => ({ userTimeZone: () => 'Pacific/Auckland' }));

const { isOdometerOrderError, odometerApi } = await import('../odometer-api');

beforeEach(() => {
	for (const fn of [get, post, put, del, getPaginated]) fn.mockReset();
});

describe('odometerApi', () => {
	test('getEntries pages through the vehicle entries', async () => {
		getPaginated.mockResolvedValue({ data: [] });
		await odometerApi.getEntries('v1');
		await odometerApi.getEntries('v1', { limit: 20, offset: 40 });
		expect(getPaginated.mock.calls.map(c => c[0])).toEqual([
			'/odometer/v1',
			'/odometer/v1?limit=20&offset=40'
		]);
	});

	test('getEntry GETs a single entry by id', async () => {
		get.mockResolvedValueOnce({ id: 'o1' });
		await expect(odometerApi.getEntry('o1')).resolves.toEqual({ id: 'o1' });
		expect(get).toHaveBeenCalledWith('/odometer/entry/o1');
	});

	const as = { headers: { 'X-Queued-For': 'user-a' } };

	test('create POSTs the reading to the vehicle path with the user time zone', async () => {
		const body = { odometer: 12_000, recordedAt: '2025-03-01T00:00:00.000Z', note: 'service' };
		post.mockResolvedValueOnce({ id: 'o2' });
		await odometerApi.create('v1', body, as);
		expect(post).toHaveBeenCalledWith(
			'/odometer/v1',
			{ ...body, timeZone: 'Pacific/Auckland' },
			as
		);
	});

	test('update PUTs with the user time zone and delete DELETEs the entry path', async () => {
		put.mockResolvedValueOnce({ id: 'o2' });
		del.mockResolvedValueOnce({ deleted: true });
		await odometerApi.update('o2', { odometer: 12_500 }, as);
		await expect(odometerApi.delete('o2', undefined, as)).resolves.toBeUndefined();
		expect(put).toHaveBeenCalledWith(
			'/odometer/o2',
			{ odometer: 12_500, timeZone: 'Pacific/Auckland' },
			as
		);
		expect(del).toHaveBeenCalledWith('/odometer/o2', as);
	});

	test('uploadPhoto posts multipart data to the odometer entry collection', async () => {
		post.mockResolvedValueOnce({ id: 'p1' });
		await odometerApi.uploadPhoto('o2', new File(['x'], 'dash.jpg'), as);
		const [url, body, options] = post.mock.calls[0] ?? [];
		expect(url).toBe('/photos/odometer_entry/o2');
		expect(options).toBe(as);
		expect((body as FormData).get('photo')).toBeInstanceOf(File);
	});

	test('a rejected create propagates the API error', async () => {
		const failure = new ApiError('Odometer must increase', 422);
		post.mockRejectedValueOnce(failure);
		await expect(
			odometerApi.create('v1', { odometer: 1, recordedAt: '2025-03-01T00:00:00.000Z' })
		).rejects.toBe(failure);
	});
});

describe('isOdometerOrderError', () => {
	const coded = (messageCode: string, status = 400) =>
		new ApiError('Mileage is out of order', status, { messageCode, values: { before: 5 } });

	test.each(['MILEAGE_NOT_AFTER_EARLIER', 'MILEAGE_NOT_BEFORE_LATER', 'MILEAGE_BELOW_INITIAL'])(
		'recognises the server order refusal %s',
		messageCode => {
			expect(isOdometerOrderError(coded(messageCode))).toBe(true);
		}
	);

	test.each([
		['another coded message', coded('ODOMETER_TOO_HIGH')],
		[
			'the same text with no code',
			new ApiError('Mileage must be greater than 5 (from earlier entry)', 400)
		],
		['another status', coded('MILEAGE_NOT_AFTER_EARLIER', 409)],
		['a plain Error', new Error('Mileage must be greater than 5 (from earlier entry)')]
	])('ignores %s', (_label, error) => {
		expect(isOdometerOrderError(error)).toBe(false);
	});
});
