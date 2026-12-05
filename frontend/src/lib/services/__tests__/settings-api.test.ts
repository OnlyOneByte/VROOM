import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const raw = vi.fn();
const del = vi.fn();
vi.mock('../api-client', async () => ({
	apiClient: { get, post, put, raw, delete: del },
	pause: (await vi.importActual<typeof import('../api-client')>('../api-client')).pause
}));

const { settingsApi, RESTORE_POLL_MS, RESTORE_TIMEOUT_MS } = await import('../settings-api');
const { ApiError, RequestTimeoutError } = await import('#lib/utils/error-handling.ts');

beforeEach(() => {
	for (const fn of [get, post, put, raw, del]) fn.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('settingsApi — settings + sync wiring', () => {
	test('getSettings GETs /settings', async () => {
		get.mockResolvedValueOnce({ unitPreferences: {} });
		await settingsApi.getSettings();
		expect(get).toHaveBeenCalledWith('/settings');
	});

	test('updateSettings PUTs /settings with the partial body', async () => {
		put.mockResolvedValueOnce({});
		const updates = { currencyUnit: 'EUR' };
		await settingsApi.updateSettings(updates);
		expect(put).toHaveBeenCalledWith('/settings', updates);
	});

	test('executeSync POSTs /sync with syncTypes + force (default false)', async () => {
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.executeSync(['backup']);
		expect(post).toHaveBeenCalledWith('/sync', { syncTypes: ['backup'], force: false });
	});

	test('executeSync resolves to the orchestrator result itself, since the client unwraps data', async () => {
		const result = { timestamp: 't', outcome: 'noop', failedProviders: [], results: {} };
		post.mockResolvedValueOnce(result);
		await expect(settingsApi.executeSync(['backup'], true)).resolves.toBe(result);
	});

	test('executeSync passes force=true when given', async () => {
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.executeSync(['backup'], true);
		expect(post).toHaveBeenCalledWith('/sync', { syncTypes: ['backup'], force: true });
	});
});

describe('settingsApi — backup listing', () => {
	test('listBackupsFromProvider URL-encodes the providerId (special chars survive)', async () => {
		get.mockResolvedValueOnce([]);
		await settingsApi.listBackupsFromProvider('prov id/with&special');
		expect(get).toHaveBeenCalledWith(
			'/sync/backups/providers?providerId=prov%20id%2Fwith%26special'
		);
	});

	test('listAllBackups GETs the providers list (no query)', async () => {
		get.mockResolvedValueOnce([]);
		await settingsApi.listAllBackups();
		expect(get).toHaveBeenCalledWith('/sync/backups/providers');
	});

	test('getRestoreProviders GETs the restore-providers list', async () => {
		get.mockResolvedValueOnce([]);
		await settingsApi.getRestoreProviders();
		expect(get).toHaveBeenCalledWith('/sync/restore/providers');
	});

	test('downloadBackup uses apiClient.raw (returns the raw Response for the file)', async () => {
		raw.mockResolvedValueOnce(new Response('zip-bytes'));
		await settingsApi.downloadBackup();
		expect(raw).toHaveBeenCalledWith('/sync/backups/download');
	});

	test('downloadBackup asks for photos only when told to', async () => {
		raw.mockResolvedValue(new Response('zip-bytes'));
		await settingsApi.downloadBackup({ photos: true });
		expect(raw).toHaveBeenLastCalledWith('/sync/backups/download?photos=1');
		await settingsApi.downloadBackup({ photos: false });
		expect(raw).toHaveBeenLastCalledWith('/sync/backups/download');
	});

	test('getPhotoRestore reads the latest photo restore', async () => {
		get.mockResolvedValueOnce(null);
		await settingsApi.getPhotoRestore();
		expect(get).toHaveBeenCalledWith('/sync/restore/photos');
	});
});

describe('settingsApi.restoreFromProvider — body branching + idempotency', () => {
	test('zip source includes fileRef in the body + sends the Idempotency-Key header', async () => {
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.restoreFromProvider({
			providerId: 'p1',
			sourceType: 'zip',
			mode: 'replace',
			fileRef: 'backups/2024.zip',
			idempotencyKey: 'idem-zip-1'
		});
		expect(post).toHaveBeenCalledWith(
			'/sync/restore/from-provider',
			{ providerId: 'p1', sourceType: 'zip', fileRef: 'backups/2024.zip', mode: 'replace' },
			{
				headers: { 'Idempotency-Key': 'idem-zip-1', Prefer: 'respond-async' },
				signal: expect.any(AbortSignal)
			}
		);
	});

	test('sheets source OMITS fileRef (the branch that drops it) + sends the idempotency header', async () => {
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.restoreFromProvider({
			providerId: 'p2',
			sourceType: 'sheets',
			mode: 'merge',
			idempotencyKey: 'idem-sheets-1'
		});
		const [, body] = post.mock.calls[0] as [string, Record<string, string>, unknown];
		expect(body).toEqual({ providerId: 'p2', sourceType: 'sheets', mode: 'merge' });
		expect(body).not.toHaveProperty('fileRef');
		expect(post.mock.calls[0]?.[2]).toEqual({
			headers: { 'Idempotency-Key': 'idem-sheets-1', Prefer: 'respond-async' },
			signal: expect.any(AbortSignal)
		});
	});
});

describe('settingsApi.uploadBackup — FormData + idempotency', () => {
	test('builds FormData with file + mode and POSTs with the Idempotency-Key header', async () => {
		post.mockResolvedValueOnce({ success: true });
		const file = new File(['zip-bytes'], 'backup.zip', { type: 'application/zip' });
		await settingsApi.uploadBackup(file, 'preview', 'idem-up-1');

		const [url, body, opts] = post.mock.calls[0] as [string, FormData, { headers: object }];
		expect(url).toBe('/sync/restore/from-backup');
		expect(body).toBeInstanceOf(FormData);
		expect((body as FormData).get('file')).toBe(file);
		expect((body as FormData).get('mode')).toBe('preview');
		expect(opts).toEqual({
			headers: { 'Idempotency-Key': 'idem-up-1', Prefer: 'respond-async' },
			signal: expect.any(AbortSignal)
		});
	});
});

describe('settingsApi — a backup uploaded in parts', () => {
	test('starts an upload with the size, then sends the parts in order', async () => {
		post.mockResolvedValueOnce({ uploadId: 'up-1', partMaxBytes: 4 });
		put.mockResolvedValue({});
		const sent: number[] = [];
		const file = new File(['0123456789'], 'backup.zip', { type: 'application/zip' });

		const started: string[] = [];
		const { signal } = new AbortController();

		expect(
			await settingsApi.uploadBackupInParts(file, {
				signal,
				onStarted: id => started.push(id),
				onSent: bytes => sent.push(bytes)
			})
		).toBe('up-1');

		expect(post.mock.calls[0]).toEqual(['/sync/restore/uploads', { size: 10 }, { signal }]);
		expect(started).toEqual(['up-1']);
		expect(put.mock.calls.every(([, , options]) => options?.signal === signal)).toBe(true);
		const parts = put.mock.calls as [string, Blob][];
		expect(parts.map(([url]) => url)).toEqual([
			'/sync/restore/uploads/up-1/parts/0',
			'/sync/restore/uploads/up-1/parts/1',
			'/sync/restore/uploads/up-1/parts/2'
		]);
		expect(await Promise.all(parts.map(([, blob]) => blob.text()))).toEqual(['0123', '4567', '89']);
		expect(sent).toEqual([4, 8, 10]);
	});

	test('cancelling an upload deletes it on the server', async () => {
		del.mockResolvedValueOnce(undefined);
		await settingsApi.cancelUpload('up-1');
		expect(del).toHaveBeenCalledWith('/sync/restore/uploads/up-1');
	});

	test('restores from the upload with the mode and an Idempotency-Key', async () => {
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.restoreFromUpload('up-1', 'merge', 'idem-parts');
		expect(post.mock.calls[0]).toEqual([
			'/sync/restore/uploads/up-1/restore',
			{ mode: 'merge' },
			{
				headers: { 'Idempotency-Key': 'idem-parts', Prefer: 'respond-async' },
				signal: expect.any(AbortSignal)
			}
		]);
	});
});

describe('settingsApi — a restore that runs as a job', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const running = (phase: string) => ({ jobId: 'job-1', state: 'running', phase });

	async function settle<T>(promise: Promise<T>): Promise<T> {
		for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(RESTORE_POLL_MS);
		return promise;
	}

	test('polls the job, reports each phase, and returns the real result', async () => {
		post.mockResolvedValueOnce(running('reading'));
		get
			.mockResolvedValueOnce(running('restoring'))
			.mockResolvedValueOnce({ jobId: 'job-1', state: 'done', result: { success: true, n: 7 } });
		const phases: string[] = [];

		const result = await settle(
			settingsApi.restoreFromUpload('up-1', 'merge', 'idem-job', phase => phases.push(phase))
		);

		expect(result).toEqual({ success: true, n: 7 });
		expect(phases).toEqual(['reading', 'restoring']);
		expect(get.mock.calls[0]?.[0]).toBe('/sync/restore/jobs/job-1');
	});

	test('a failed job throws the same error the request would have', async () => {
		post.mockResolvedValueOnce(running('reading'));
		get.mockResolvedValueOnce({
			jobId: 'job-1',
			state: 'failed',
			error: { status: 409, code: 'ConflictError', message: 'Records clash' }
		});

		const outcome = settle(settingsApi.restoreFromUpload('up-1', 'replace', 'k').catch(e => e));
		expect(await outcome).toMatchObject({
			statusCode: 409,
			code: 'ConflictError',
			message: 'Records clash'
		});
	});

	test.each([521, 522, 524])(
		'a proxy answering %i while polling is not an error: it keeps polling',
		async status => {
			post.mockResolvedValueOnce(running('restoring'));
			get
				.mockRejectedValueOnce(new ApiError(`Request failed with status ${status}`, status))
				.mockResolvedValueOnce({ jobId: 'job-1', state: 'done', result: { success: true } });

			expect(await settle(settingsApi.restoreFromUpload('up-1', 'merge', 'k'))).toEqual({
				success: true
			});
			expect(get).toHaveBeenCalledTimes(2);
		}
	);

	test('waiting between polls leaves no abort listeners behind', async () => {
		const added = vi.spyOn(AbortSignal.prototype, 'addEventListener');
		const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
		post.mockResolvedValueOnce(running('restoring'));
		for (let i = 0; i < 5; i++) get.mockResolvedValueOnce(running('restoring'));
		get.mockResolvedValueOnce({ jobId: 'job-1', state: 'done', result: { success: true } });

		await settle(settingsApi.restoreFromUpload('up-1', 'merge', 'k'));
		const aborts = (spy: typeof added) => spy.mock.calls.filter(([type]) => type === 'abort');
		const counts = [aborts(added).length, aborts(removed).length];
		added.mockRestore();
		removed.mockRestore();

		expect(counts).toEqual([6, 6]);
	});

	test('a job the server no longer knows ends with its own error, not a 404', async () => {
		post.mockResolvedValueOnce(running('restoring'));
		get.mockRejectedValueOnce(new ApiError('Restore job not found', 404));

		const outcome = settle(settingsApi.restoreFromUpload('up-1', 'merge', 'k').catch(e => e));
		expect(await outcome).toMatchObject({ statusCode: 410, code: 'RESTORE_JOB_LOST' });
	});
});

describe('settingsApi restores give up after the restore deadline', () => {
	afterEach(() => vi.useRealTimers());

	function hangUntilAborted() {
		post.mockImplementationOnce(
			(_url: string, _body: unknown, opts: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) =>
					opts.signal.addEventListener('abort', () => reject(opts.signal.reason))
				)
		);
	}

	test('a restore that never answers fails with a timeout just after the deadline', async () => {
		vi.useFakeTimers();
		hangUntilAborted();
		const file = new File(['zip-bytes'], 'backup.zip', { type: 'application/zip' });
		const outcome = settingsApi.uploadBackup(file, 'replace', 'idem-hang').catch(e => e);

		await vi.advanceTimersByTimeAsync(RESTORE_TIMEOUT_MS - 1);
		expect(post.mock.calls[0]?.[2].signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await outcome).toBeInstanceOf(RequestTimeoutError);
	});

	test('a restore that answers in time is not aborted later', async () => {
		vi.useFakeTimers();
		post.mockResolvedValueOnce({ success: true });
		await settingsApi.restoreFromProvider({
			providerId: 'p1',
			sourceType: 'sheets',
			mode: 'merge',
			idempotencyKey: 'idem-fast'
		});

		await vi.advanceTimersByTimeAsync(RESTORE_TIMEOUT_MS);

		expect(post.mock.calls[0]?.[2].signal.aborted).toBe(false);
	});
});
