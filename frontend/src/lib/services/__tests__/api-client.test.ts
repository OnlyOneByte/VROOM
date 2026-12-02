import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { apiClient, getApiBaseUrl, pause, withPagination } = await import('../api-client');
const { NetworkError } = await import('#lib/utils/error-handling.ts');
const { ApiError } = await import('#lib/utils/error-handling.ts');

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

function jsonResponse(body: unknown, { ok = true, status = 200 } = {}): Response {
	return {
		ok,
		status,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve(body)
	} as unknown as Response;
}

async function captureError(p: Promise<unknown>): Promise<InstanceType<typeof ApiError>> {
	try {
		await p;
		throw new Error('expected the promise to reject, but it resolved');
	} catch (e) {
		return e as InstanceType<typeof ApiError>;
	}
}

beforeEach(() => {
	mockFetch.mockReset();
});
afterEach(() => {
	vi.clearAllMocks();
});

describe('pause', () => {
	test('a signal that is already aborted ends the wait at once, with its reason', async () => {
		vi.useFakeTimers();
		try {
			const controller = new AbortController();
			controller.abort(new Error('gave up'));
			const outcome = pause(60_000, controller.signal).catch(e => e);

			expect(vi.getTimerCount()).toBe(0);
			expect(await outcome).toMatchObject({ message: 'gave up' });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('getApiBaseUrl', () => {
	test('is the versioned API path when PUBLIC_API_URL is unset (same-origin)', () => {
		expect(getApiBaseUrl()).toBe('/api/v1');
	});
});

describe('request envelope unwrapping', () => {
	test('GET unwraps the { success, data } envelope to data', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: { id: 'v1' } }));
		const result = await apiClient.get<{ id: string }>('/vehicles/v1');
		expect(result).toEqual({ id: 'v1' });
	});

	test('a response WITHOUT a data field is returned as-is (no over-unwrap)', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ count: 3, monthlyTotal: 10 }));
		const result = await apiClient.get('/reminders/recurring-cost');
		expect(result).toEqual({ count: 3, monthlyTotal: 10 });
	});

	test('a falsy-but-present data value (data: 0) still unwraps (uses !== undefined, not truthiness)', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: 0 }));
		const result = await apiClient.get<number>('/some-count');
		expect(result).toBe(0);
	});

	test('a non-JSON response (204, no content-type) is returned without parsing', async () => {
		const raw = {
			ok: true,
			status: 204,
			headers: new Headers(),
			json: () => Promise.reject(new Error('no body'))
		};
		mockFetch.mockResolvedValueOnce(raw as unknown as Response);
		const result = await apiClient.delete('/expenses/e1');
		expect(result).toBe(raw);
	});
});

describe('request method + header behavior', () => {
	test('GET sends method GET, credentials include, and no Content-Type (no body)', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: [] }));
		await apiClient.get('/vehicles');
		const [url, init] = mockFetch.mock.calls[0] ?? [];
		expect(url).toBe('/api/v1/vehicles');
		expect(init?.method).toBe('GET');
		expect(init?.credentials).toBe('include');
		expect((init?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
	});

	test('POST with a body sets Content-Type application/json and JSON-stringifies it', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'e1' } }));
		await apiClient.post('/expenses', { amount: 42 });
		const [, init] = mockFetch.mock.calls[0] ?? [];
		expect(init?.method).toBe('POST');
		expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
		expect(init?.body).toBe(JSON.stringify({ amount: 42 }));
	});

	test('a FormData body is passed through untouched (no Content-Type, no stringify)', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'p1' } }));
		const fd = new FormData();
		fd.append('photo', 'x');
		await apiClient.post('/photos', fd, {});
		const [, init] = mockFetch.mock.calls[0] ?? [];
		expect((init?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
		expect(init?.body).toBe(fd);
	});
});

describe('request error handling', () => {
	test('a non-ok response throws ApiError carrying the backend error.message + code + status', async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse(
				{ error: { message: 'Vehicle not found', code: 'NOT_FOUND' } },
				{ ok: false, status: 404 }
			)
		);
		const err = await captureError(apiClient.get('/vehicles/x'));
		expect(err).toBeInstanceOf(ApiError);
		expect(err.message).toBe('Vehicle not found');
		expect(err.statusCode).toBe(404);
		expect(err.code).toBe('NOT_FOUND');
	});

	test('falls back to errorBody.message when there is no nested error object', async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse({ message: 'top-level message' }, { ok: false, status: 400 })
		);
		const err = await captureError(apiClient.get('/x'));
		expect(err.message).toBe('top-level message');
	});

	test('array error.details are wrapped as { validationErrors }', async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse(
				{ error: { message: 'Invalid', code: 'VALIDATION_ERROR', details: ['amount required'] } },
				{ ok: false, status: 400 }
			)
		);
		const err = await captureError(apiClient.post('/expenses', {}));
		expect(err.details).toEqual({ validationErrors: ['amount required'] });
	});

	test('falls back to a status message when the error body is not JSON', async () => {
		const bad = {
			ok: false,
			status: 500,
			headers: new Headers({ 'content-type': 'text/html' }),
			json: () => Promise.reject(new Error('not json'))
		};
		mockFetch.mockResolvedValueOnce(bad as unknown as Response);
		const err = await captureError(apiClient.get('/x'));
		expect(err.message).toBe('Request failed with status 500');
		expect(err.statusCode).toBe(500);
	});
});

describe('getPaginated (requestFull — does NOT unwrap data)', () => {
	test('returns the full { data, pagination } envelope, not just data', async () => {
		const envelope = {
			data: [{ id: 'e1' }],
			pagination: { totalCount: 1, limit: 20, offset: 0, hasMore: false }
		};
		mockFetch.mockResolvedValueOnce(jsonResponse(envelope));
		const result = await apiClient.getPaginated('/expenses');
		expect(result).toEqual(envelope);
		expect(result.pagination.totalCount).toBe(1);
	});

	test('getPaginated throws ApiError on a non-ok response', async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse({ error: { message: 'Boom', code: 'X' } }, { ok: false, status: 500 })
		);
		await expect(apiClient.getPaginated('/expenses')).rejects.toThrow(ApiError);
	});
});

describe('withPagination', () => {
	test('appends limit + offset as query params', () => {
		expect(withPagination('/expenses', { limit: 20, offset: 40 })).toBe(
			'/expenses?limit=20&offset=40'
		);
	});

	test('includes offset=0 (it is defined) but omits undefined params', () => {
		expect(withPagination('/expenses', { offset: 0 })).toBe('/expenses?offset=0');
	});

	test('returns the bare url when no params are given', () => {
		expect(withPagination('/expenses')).toBe('/expenses');
	});
});

describe('apiClient.raw', () => {
	test('prefixes a relative url with the base and always sends credentials: include', async () => {
		const resp = jsonResponse({ ok: true });
		mockFetch.mockResolvedValueOnce(resp);

		const out = await apiClient.raw('/backup/export');

		expect(out).toBe(resp);
		expect(mockFetch).toHaveBeenCalledTimes(1);
		const [url, init] = mockFetch.mock.calls[0] ?? [];
		expect(url).toBe('/api/v1/backup/export');
		expect(init?.credentials).toBe('include');
	});

	test('passes an absolute http url through unchanged (no base prefix)', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({}));
		await apiClient.raw('https://cdn.example.com/file.zip');
		const [url] = mockFetch.mock.calls[0] ?? [];
		expect(url).toBe('https://cdn.example.com/file.zip');
	});

	test('forwards the method + headers options', async () => {
		mockFetch.mockResolvedValueOnce(jsonResponse({}));
		await apiClient.raw('/backup/export', {
			method: 'POST',
			headers: { 'X-Test': '1' }
		});
		const [, init] = mockFetch.mock.calls[0] ?? [];
		expect(init?.method).toBe('POST');
		expect(init?.headers).toEqual({ 'X-Test': '1' });
		expect(init?.credentials).toBe('include');
	});

	test('a non-ok download rejects with the backend ApiError instead of resolving', async () => {
		mockFetch.mockResolvedValueOnce(
			jsonResponse(
				{ error: { message: 'Backup not found', code: 'NOT_FOUND' } },
				{ ok: false, status: 404 }
			)
		);
		const err = await captureError(apiClient.raw('/sync/backups/download'));
		expect(err).toBeInstanceOf(ApiError);
		expect(err.statusCode).toBe(404);
		expect(err.message).toBe('Backup not found');
	});
});

describe('network failures', () => {
	test('a fetch that never gets a response rejects with NetworkError, keeping the cause', async () => {
		const cause = new TypeError('Load failed');
		mockFetch.mockRejectedValueOnce(cause).mockRejectedValueOnce(cause);
		const err = await captureError(apiClient.get('/vehicles'));
		expect(err).toBeInstanceOf(NetworkError);
		expect(err).toBeInstanceOf(TypeError);
		expect((err as Error).cause).toBe(cause);
	});

	test('a read whose connection drops once is sent again and succeeds', async () => {
		mockFetch
			.mockRejectedValueOnce(new TypeError('net::ERR_NETWORK_CHANGED'))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: [{ id: 'v1' }] }));
		expect(await apiClient.get('/vehicles')).toEqual([{ id: 'v1' }]);
		expect(mockFetch).toHaveBeenCalledTimes(2);
	});

	test('a raw download whose connection drops is not sent again, so no second export starts', async () => {
		mockFetch.mockRejectedValueOnce(new TypeError('net::ERR_NETWORK_CHANGED'));
		const err = await captureError(apiClient.raw('/sync/backups/download'));
		expect(err).toBeInstanceOf(NetworkError);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	test('the pause before a retry lets go of the caller’s signal once it is over', async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, 'removeEventListener');
		mockFetch
			.mockRejectedValueOnce(new TypeError('Failed to fetch'))
			.mockResolvedValueOnce(jsonResponse({ success: true, data: [] }));
		await apiClient.get('/vehicles', { signal: controller.signal });
		expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
	});

	test('a write whose connection drops is not sent again', async () => {
		mockFetch.mockRejectedValueOnce(new TypeError('net::ERR_NETWORK_CHANGED'));
		const err = await captureError(apiClient.post('/expenses', { amount: 1 }));
		expect(err).toBeInstanceOf(NetworkError);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	test('a read is not sent again while the browser says it is offline', async () => {
		const writable = navigator as { onLine: boolean };
		const was = writable.onLine;
		writable.onLine = false;
		try {
			mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
			const err = await captureError(apiClient.get('/vehicles'));
			expect(err).toBeInstanceOf(NetworkError);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		} finally {
			writable.onLine = was;
		}
	});

	test('a read the caller aborts during the pause before the retry is not sent again', async () => {
		const controller = new AbortController();
		mockFetch.mockImplementationOnce(() => {
			setTimeout(() => controller.abort(new Error('left the page')), 0);
			return Promise.reject(new TypeError('Failed to fetch'));
		});
		const err = await captureError(apiClient.get('/vehicles', { signal: controller.signal }));
		expect((err as Error).message).toBe('left the page');
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	test('a caller-aborted request rejects with the abort error, not NetworkError', async () => {
		const controller = new AbortController();
		controller.abort();
		const abortError = new DOMException('The operation was aborted.', 'AbortError');
		mockFetch.mockRejectedValueOnce(abortError);
		const err = await captureError(apiClient.get('/vehicles', { signal: controller.signal }));
		expect(err).toBe(controller.signal.reason);
		expect((err as unknown as DOMException).name).toBe('AbortError');
	});

	test('an abort with a reason rejects with that reason, even if fetch drops it', async () => {
		const controller = new AbortController();
		const reason = new Error('timed out');
		controller.abort(reason);
		mockFetch.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));
		const err = await captureError(apiClient.get('/vehicles', { signal: controller.signal }));
		expect(err).toBe(reason);
	});
});
