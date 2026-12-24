import { afterEach, describe, it, expect, onTestFinished, vi, beforeEach } from 'vitest';
import { settingsStore, UPLOAD_DELETE_RETRY_MS } from '../settings.svelte';
import { themeStore } from '../theme.svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { RESTORE_PART_BYTES, settingsApi } from '#lib/services/settings-api.ts';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function okJson(data: unknown) {
	return {
		ok: true,
		status: 200,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve({ success: true, data })
	};
}

function errJson(status: number, message = 'boom') {
	return {
		ok: false,
		status,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve({ error: { message } })
	};
}

const SETTINGS = {
	unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
	currencyUnit: 'EUR'
};

describe('settings store — state-management contracts', () => {
	beforeEach(() => {
		mockFetch.mockReset();
		settingsStore.reset();
	});

	it('update() replaces settings state with the server response and returns it', async () => {
		mockFetch.mockResolvedValueOnce(okJson(SETTINGS));
		const returned = await settingsStore.update({ currencyUnit: 'EUR' });
		expect(returned).toEqual(SETTINGS);
		expect(settingsStore.settings).toEqual(SETTINGS);
		expect(settingsStore.unitPreferences.distanceUnit).toBe('kilometers');
		expect(settingsStore.error).toBe(null);
	});

	it('ensureLoaded() shares an in-flight load and then reuses the loaded settings', async () => {
		mockFetch.mockResolvedValueOnce(okJson(SETTINGS));
		const [, first] = await Promise.all([settingsStore.load(), settingsStore.ensureLoaded()]);
		const second = await settingsStore.ensureLoaded();
		expect(first).toEqual(SETTINGS);
		expect(second).toBe(first);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it('ensureLoaded() rejects with the load error when nothing is loaded', async () => {
		mockFetch.mockResolvedValueOnce(errJson(500, 'load failed'));
		await expect(settingsStore.ensureLoaded()).rejects.toMatchObject({ statusCode: 500 });
		expect(settingsStore.error).toBe(SERVER_FAILURE_MESSAGE);
	});

	it('update() RE-THROWS on failure (and records the error) so the caller await rejects', async () => {
		mockFetch.mockResolvedValueOnce(errJson(500, 'update failed'));
		await expect(settingsStore.update({ currencyUnit: 'EUR' })).rejects.toBeDefined();
		expect(settingsStore.error).toBe(SERVER_FAILURE_MESSAGE);
	});

	it('a non-preview restoreFromProvider REFRESHES state via load() (second fetch = the reload)', async () => {
		mockFetch
			.mockResolvedValueOnce(okJson({ success: true, imported: {} }))
			.mockResolvedValueOnce(okJson(SETTINGS));

		await settingsStore.restoreFromProvider({
			providerId: 'p1',
			sourceType: 'zip',
			mode: 'replace',
			idempotencyKey: 'k1'
		});

		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(settingsStore.settings).toEqual(SETTINGS);
	});

	it('a PREVIEW restoreFromProvider does NOT reload (read-only — no state change to reflect)', async () => {
		mockFetch.mockResolvedValueOnce(okJson({ success: true, preview: {} }));

		await settingsStore.restoreFromProvider({
			providerId: 'p1',
			sourceType: 'zip',
			mode: 'preview',
			idempotencyKey: 'k2'
		});

		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(settingsStore.settings).toBeNull();
	});

	it('a non-preview uploadBackup REFRESHES state via load() (second fetch = the reload)', async () => {
		mockFetch
			.mockResolvedValueOnce(okJson({ success: true, imported: {} }))
			.mockResolvedValueOnce(okJson(SETTINGS));

		const file = new File(['backup-bytes'], 'vroom-backup.zip', { type: 'application/zip' });
		await settingsStore.uploadBackup(file, 'replace');

		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(settingsStore.settings).toEqual(SETTINGS);
	});

	it('a PREVIEW uploadBackup does NOT reload (read-only — no state change to reflect)', async () => {
		mockFetch.mockResolvedValueOnce(okJson({ success: true, preview: {} }));

		const file = new File(['backup-bytes'], 'vroom-backup.zip', { type: 'application/zip' });
		await settingsStore.uploadBackup(file, 'preview');

		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(settingsStore.settings).toBeNull();
	});

	describe('a backup over the part size', () => {
		const bigFile = () => {
			const file = new File(['zip'], 'big-backup.zip', { type: 'application/zip' });
			Object.defineProperty(file, 'size', { value: RESTORE_PART_BYTES + 1 });
			return file;
		};

		const OK = { success: true } as never;

		function partsUploads(...ids: string[]) {
			const queue = [...ids];
			return vi
				.spyOn(settingsApi, 'uploadBackupInParts')
				.mockImplementation(async (_file, options) => {
					const id = queue.shift() ?? 'up-extra';
					options?.onStarted?.(id);
					options?.onSent?.(RESTORE_PART_BYTES);
					return id;
				});
		}

		afterEach(() => {
			settingsStore.reset();
			vi.restoreAllMocks();
		});

		it('is sent in parts once, and the preview and the restore both use that upload', async () => {
			const upload = partsUploads('up-1');
			const restore = vi.spyOn(settingsApi, 'restoreFromUpload').mockResolvedValue(OK);
			const single = vi.spyOn(settingsApi, 'uploadBackup');
			mockFetch.mockResolvedValue(okJson(SETTINGS));
			const file = bigFile();

			await settingsStore.uploadBackup(file, 'preview');
			await settingsStore.uploadBackup(file, 'replace');

			expect(upload).toHaveBeenCalledTimes(1);
			expect(restore.mock.calls.map(([id, mode]) => [id, mode])).toEqual([
				['up-1', 'preview'],
				['up-1', 'replace']
			]);
			expect(single).not.toHaveBeenCalled();
		});

		it('a refused replace keeps the upload, so merging instead does not send the file again', async () => {
			const upload = partsUploads('up-1');
			const restore = vi
				.spyOn(settingsApi, 'restoreFromUpload')
				.mockResolvedValueOnce(OK)
				.mockRejectedValueOnce(new ApiError('Record conflict', 409))
				.mockResolvedValueOnce(OK);
			mockFetch.mockResolvedValue(okJson(SETTINGS));
			const file = bigFile();

			await settingsStore.uploadBackup(file, 'preview');
			await expect(settingsStore.uploadBackup(file, 'replace')).rejects.toMatchObject({
				statusCode: 409
			});
			await settingsStore.uploadBackup(file, 'merge');

			expect(upload).toHaveBeenCalledTimes(1);
			expect(restore.mock.calls.map(([id, mode]) => [id, mode])).toEqual([
				['up-1', 'preview'],
				['up-1', 'replace'],
				['up-1', 'merge']
			]);
		});

		it('discarding deletes the kept upload on the server, and a new file replaces the old one', async () => {
			partsUploads('up-1', 'up-2', 'up-3');
			vi.spyOn(settingsApi, 'restoreFromUpload').mockResolvedValue(OK);
			const cancel = vi.spyOn(settingsApi, 'cancelUpload').mockResolvedValue();

			await settingsStore.uploadBackup(bigFile(), 'preview');
			await settingsStore.uploadBackup(bigFile(), 'preview');
			await vi.waitFor(() => expect(cancel.mock.calls).toEqual([['up-1']]));

			settingsStore.discardUpload();
			await vi.waitFor(() => expect(cancel.mock.calls).toEqual([['up-1'], ['up-2']]));
		});

		it('discarding while the parts upload stops sending them', async () => {
			let signal: AbortSignal | undefined;
			vi.spyOn(settingsApi, 'uploadBackupInParts').mockImplementation(
				(_file, options) =>
					new Promise((_resolve, reject) => {
						signal = options?.signal;
						options?.onStarted?.('up-1');
						signal?.addEventListener('abort', () => reject(new Error('aborted')));
					})
			);
			const cancel = vi.spyOn(settingsApi, 'cancelUpload').mockResolvedValue();

			const running = settingsStore.uploadBackup(bigFile(), 'preview').catch(e => e);
			await vi.waitFor(() => expect(signal).toBeDefined());
			settingsStore.discardUpload();

			expect(signal?.aborted).toBe(true);
			expect(await running).toBeInstanceOf(Error);
			await vi.waitFor(() => expect(cancel.mock.calls).toEqual([['up-1']]));
			expect(settingsStore.uploadProgress).toBeNull();
		});

		it('the delete waits for the aborted part to settle, and retries once if the upload was busy', async () => {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
			let settle: (reason: Error) => void = () => {};
			vi.spyOn(settingsApi, 'uploadBackupInParts').mockImplementation(
				(_file, options) =>
					new Promise((_resolve, reject) => {
						options?.onStarted?.('up-1');
						settle = reject;
					})
			);
			const cancel = vi
				.spyOn(settingsApi, 'cancelUpload')
				.mockRejectedValueOnce(new ApiError('This upload is in use', 409))
				.mockResolvedValueOnce();

			const running = settingsStore.uploadBackup(bigFile(), 'preview').catch(e => e);
			await vi.advanceTimersByTimeAsync(0);
			settingsStore.discardUpload();
			await vi.advanceTimersByTimeAsync(0);
			expect(cancel, 'not while the part is still being sent').not.toHaveBeenCalled();

			settle(new Error('aborted'));
			await running;
			await vi.advanceTimersByTimeAsync(0);
			expect(cancel).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(UPLOAD_DELETE_RETRY_MS);
			expect(cancel).toHaveBeenCalledTimes(2);
		});

		it('is sent again when the kept upload has expired', async () => {
			const upload = partsUploads('up-1', 'up-2');
			const restore = vi
				.spyOn(settingsApi, 'restoreFromUpload')
				.mockResolvedValueOnce({ success: true } as never)
				.mockRejectedValueOnce(new ApiError('Restore upload not found', 404))
				.mockResolvedValueOnce({ success: true } as never);
			mockFetch.mockResolvedValue(okJson(SETTINGS));
			const file = bigFile();

			await settingsStore.uploadBackup(file, 'preview');
			await settingsStore.uploadBackup(file, 'merge');

			expect(upload).toHaveBeenCalledTimes(2);
			expect(restore.mock.calls.map(([id]) => id)).toEqual(['up-1', 'up-1', 'up-2']);
		});

		it('shows how much has been sent while the parts upload', async () => {
			const seen: unknown[] = [];
			vi.spyOn(settingsApi, 'uploadBackupInParts').mockImplementation(async (_file, options) => {
				options?.onSent?.(RESTORE_PART_BYTES);
				seen.push(settingsStore.uploadProgress);
				return 'up-1';
			});
			vi.spyOn(settingsApi, 'restoreFromUpload').mockResolvedValue(OK);

			await settingsStore.uploadBackup(bigFile(), 'preview');

			expect(seen).toEqual([{ sentBytes: RESTORE_PART_BYTES, totalBytes: RESTORE_PART_BYTES + 1 }]);
			expect(settingsStore.uploadProgress).toBeNull();
		});
	});

	it('reset() clears settings, error, and loading state (the logout path)', async () => {
		mockFetch.mockResolvedValueOnce(okJson(SETTINGS));
		await settingsStore.load();
		expect(settingsStore.settings).toEqual(SETTINGS);

		settingsStore.reset();
		expect(settingsStore.settings).toBeNull();
		expect(settingsStore.error).toBeNull();
		expect(settingsStore.isLoading).toBe(false);
	});

	it('the unitPreferences getter falls back to defaults when settings is null', () => {
		expect(settingsStore.settings).toBeNull();
		expect(settingsStore.unitPreferences.distanceUnit).toBe('miles');
		expect(settingsStore.unitPreferences.volumeUnit).toBe('gallons_us');
	});

	it('concurrent load() calls share one request', async () => {
		mockFetch.mockResolvedValueOnce(okJson(SETTINGS));

		await Promise.all([settingsStore.load(), settingsStore.load(), settingsStore.load()]);

		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(settingsStore.settings).toEqual(SETTINGS);
	});

	it('a load() after the previous one finished fetches fresh settings', async () => {
		mockFetch
			.mockResolvedValueOnce(okJson(SETTINGS))
			.mockResolvedValueOnce(okJson({ ...SETTINGS, currencyUnit: 'GBP' }));

		await settingsStore.load();
		await settingsStore.load();

		expect(mockFetch).toHaveBeenCalledTimes(2);
		expect(settingsStore.settings?.currencyUnit).toBe('GBP');
	});

	it('a restore that finishes while a load is in flight still reloads afterwards', async () => {
		let answerLoad: (value: unknown) => void = () => {};
		mockFetch
			.mockImplementationOnce(() => new Promise(resolve => (answerLoad = resolve)))
			.mockResolvedValueOnce(okJson({ success: true, imported: {} }))
			.mockResolvedValueOnce(okJson({ ...SETTINGS, currencyUnit: 'GBP' }));

		const staleLoad = settingsStore.load();
		const restore = settingsStore.restoreFromProvider({
			providerId: 'p1',
			sourceType: 'zip',
			mode: 'replace',
			idempotencyKey: 'k3'
		});
		answerLoad(okJson(SETTINGS));
		await Promise.all([staleLoad, restore]);

		expect(mockFetch).toHaveBeenCalledTimes(3);
		expect(settingsStore.settings?.currencyUnit).toBe('GBP');
	});

	it('an uploaded restore shows the phase the server reports, and clears it once done', async () => {
		let finish: (value: never) => void = () => {};
		const upload = vi
			.spyOn(settingsApi, 'uploadBackup')
			.mockImplementation((_file, _mode, _key, onPhase) => {
				onPhase?.('reading');
				onPhase?.('restoring');
				return new Promise(resolve => (finish = resolve));
			});
		onTestFinished(() => upload.mockRestore());

		const file = new File(['backup-bytes'], 'vroom-backup.zip', { type: 'application/zip' });
		const restore = settingsStore.uploadBackup(file, 'preview');

		expect(settingsStore.restorePhase).toBe('restoring');
		finish({ success: true, preview: {} } as never);
		await restore;
		expect(settingsStore.restorePhase).toBeNull();
	});

	it('a restore from storage shows its phase, and clears it when it fails', async () => {
		let fail: (error: unknown) => void = () => {};
		const fromProvider = vi.spyOn(settingsApi, 'restoreFromProvider').mockImplementation(opts => {
			opts.onPhase?.('downloading');
			return new Promise((_resolve, reject) => (fail = reject));
		});
		onTestFinished(() => fromProvider.mockRestore());

		const restore = settingsStore
			.restoreFromProvider({
				providerId: 'p1',
				sourceType: 'zip',
				mode: 'merge',
				idempotencyKey: 'k4'
			})
			.catch(e => e);

		expect(settingsStore.restorePhase).toBe('downloading');
		fail(new ApiError('Records clash', 409));
		expect(await restore).toMatchObject({ statusCode: 409 });
		expect(settingsStore.restorePhase).toBeNull();
	});
});

describe('settings store load() reconciles the server theme', () => {
	beforeEach(() => {
		mockFetch.mockReset();
		settingsStore.reset();
		themeStore.setTheme('default');
		document.documentElement.removeAttribute('data-theme');
	});

	it('load() adopts the server themePreference (calls reconcileServerTheme with it)', async () => {
		mockFetch.mockResolvedValueOnce(okJson({ ...SETTINGS, themePreference: 'electric' }));
		await settingsStore.load();
		expect(themeStore.themeId).toBe('electric');
		expect(document.documentElement.getAttribute('data-theme')).toBe('electric');
	});

	it('load() with no server themePreference leaves the local theme untouched (no-op reconcile)', async () => {
		themeStore.setTheme('electric');
		document.documentElement.removeAttribute('data-theme');
		mockFetch.mockResolvedValueOnce(okJson(SETTINGS));
		await settingsStore.load();
		expect(themeStore.themeId).toBe('electric');
	});
});
