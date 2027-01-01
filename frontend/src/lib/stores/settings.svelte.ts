import { browser } from '$app/env';
import type {
	UnitPreferences,
	UserSettings,
	BackupFileInfo,
	ProviderBackupList,
	RestoreProviderInfo,
	RestoreResult
} from '../types/index.js';
import { RESTORE_PART_BYTES, type RestorePhase, settingsApi } from '#lib/services/settings-api.ts';
import { themeStore } from '#lib/stores/theme.svelte.ts';
import { onSignOut } from '#lib/stores/sign-out-hooks.ts';
import { triggerBlobDownload } from '#lib/utils/download.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { useSettingsCurrency } from '#lib/utils/formatters.ts';

export const UPLOAD_DELETE_RETRY_MS = 5000;

const DEFAULT_UNIT_PREFERENCES: UnitPreferences = {
	distanceUnit: 'miles',
	volumeUnit: 'gallons_us',
	chargeUnit: 'kwh'
};

function createSettingsStore() {
	let settings = $state<UserSettings | null>(null);
	let isLoading = $state(false);
	let error = $state<string | null>(null);
	let restoreProviders = $state<RestoreProviderInfo[]>([]);
	let inFlight: Promise<void> | null = null;
	let loadFailure: unknown = null;
	let uploadProgress = $state<{ sentBytes: number; totalBytes: number } | null>(null);
	let restorePhase = $state<RestorePhase | null>(null);
	const showPhase = (phase: RestorePhase) => {
		restorePhase = phase;
	};
	let uploaded: { file: File; uploadId: string } | null = null;
	let sending: AbortController | null = null;
	let sendingDone: Promise<unknown> | null = null;

	let account = 0;

	async function fetchSettings(): Promise<void> {
		const requestedFor = account;
		isLoading = true;
		error = null;
		loadFailure = null;
		try {
			const loaded = await settingsApi.getSettings();
			if (requestedFor !== account) return;
			settings = loaded;
			themeStore.reconcileServerTheme(loaded.themePreference);
			isLoading = false;
		} catch (err) {
			if (requestedFor !== account) return;
			loadFailure = err;
			error = userFacingErrorMessage(err);
			isLoading = false;
		}
	}

	async function ensureLoaded(): Promise<UserSettings> {
		if (!settings) await load();
		if (settings) return settings;
		throw loadFailure ?? new Error('Settings did not load');
	}

	async function deleteOnceIdle(uploadId: string, stillSending: Promise<unknown> | null) {
		await stillSending?.catch(() => undefined);
		try {
			await settingsApi.cancelUpload(uploadId);
		} catch (err) {
			if (!(err instanceof ApiError && err.statusCode === 409)) return;
			await new Promise(resolve => setTimeout(resolve, UPLOAD_DELETE_RETRY_MS));
			await settingsApi.cancelUpload(uploadId).catch(() => undefined);
		}
	}

	function discardUpload(): void {
		sending?.abort();
		const stillSending = sendingDone;
		sending = null;
		sendingDone = null;
		uploadProgress = null;
		const leftOnServer = uploaded?.uploadId ?? null;
		uploaded = null;
		if (leftOnServer) void deleteOnceIdle(leftOnServer, stillSending);
	}

	async function sendInParts(file: File): Promise<string> {
		discardUpload();
		const controller = new AbortController();
		sending = controller;
		uploadProgress = { sentBytes: 0, totalBytes: file.size };
		try {
			const upload = settingsApi.uploadBackupInParts(file, {
				signal: controller.signal,
				onStarted: uploadId => {
					uploaded = { file, uploadId };
				},
				onSent: sentBytes => {
					uploadProgress = { sentBytes, totalBytes: file.size };
				}
			});
			sendingDone = upload;
			return await upload;
		} catch (err) {
			if (sending === controller) {
				sendingDone = null;
				discardUpload();
			}
			throw err;
		} finally {
			if (sending === controller) {
				sending = null;
				sendingDone = null;
				uploadProgress = null;
			}
		}
	}

	async function restoreInParts(
		file: File,
		mode: 'preview' | 'replace' | 'merge',
		idempotencyKey: string
	): Promise<RestoreResult> {
		const reused = uploaded?.file === file ? uploaded.uploadId : null;
		const uploadId = reused ?? (await sendInParts(file));
		let result: RestoreResult;
		try {
			result = await settingsApi.restoreFromUpload(uploadId, mode, idempotencyKey, showPhase);
		} catch (err) {
			const expired = reused && err instanceof ApiError && err.statusCode === 404;
			if (!expired) throw err;
			uploaded = null;
			result = await settingsApi.restoreFromUpload(
				await sendInParts(file),
				mode,
				`${idempotencyKey}-again`,
				showPhase
			);
		}
		if (mode !== 'preview') uploaded = null;
		return result;
	}

	async function reloadAfterChange(): Promise<void> {
		await inFlight;
		await load();
	}

	function load(): Promise<void> {
		if (inFlight) return inFlight;
		const request = fetchSettings().finally(() => {
			if (inFlight === request) inFlight = null;
		});
		inFlight = request;
		return request;
	}

	return {
		get settings() {
			return settings;
		},
		get unitPreferences() {
			return settings?.unitPreferences ?? DEFAULT_UNIT_PREFERENCES;
		},
		get isLoading() {
			return isLoading;
		},
		get loadFailure(): unknown {
			return loadFailure;
		},
		get error() {
			return error;
		},

		load,
		ensureLoaded,

		async update(updates: Partial<UserSettings>) {
			const requestedFor = account;
			isLoading = true;
			error = null;
			try {
				const saved = await settingsApi.updateSettings(updates);
				if (requestedFor !== account) return saved;
				settings = saved;
				isLoading = false;
				return saved;
			} catch (err) {
				if (requestedFor === account) {
					error = userFacingErrorMessage(err);
					isLoading = false;
				}
				throw err;
			}
		},

		async downloadBackup(options: { photos?: boolean } = {}) {
			if (!browser) return;
			error = null;
			try {
				const response = await settingsApi.downloadBackup(options);
				const blob = await response.blob();
				triggerBlobDownload(
					blob,
					`vroom-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`
				);
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		get uploadProgress() {
			return uploadProgress;
		},

		get restorePhase() {
			return restorePhase;
		},

		async uploadBackup(file: File, mode: 'preview' | 'replace' | 'merge' = 'preview') {
			error = null;
			try {
				const idempotencyKey = `restore-${mode}-${file.name}-${file.size}-${Date.now()}`;
				const result =
					file.size > RESTORE_PART_BYTES
						? await restoreInParts(file, mode, idempotencyKey)
						: await settingsApi.uploadBackup(file, mode, idempotencyKey, showPhase);

				if (mode !== 'preview') {
					await reloadAfterChange();
				}
				return result;
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			} finally {
				restorePhase = null;
			}
		},

		async executeSync(syncTypes: 'backup'[], force = false, providerIds?: string[]) {
			error = null;
			try {
				return await settingsApi.executeSync(syncTypes, force, providerIds);
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		async listBackupsFromProvider(providerId: string): Promise<BackupFileInfo[]> {
			error = null;
			try {
				return await settingsApi.listBackupsFromProvider(providerId);
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		async listAllBackups(): Promise<ProviderBackupList[]> {
			error = null;
			try {
				return await settingsApi.listAllBackups();
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		async restoreFromProvider(opts: {
			providerId: string;
			sourceType: 'zip' | 'sheets';
			mode: 'preview' | 'replace' | 'merge';
			fileRef?: string;
			idempotencyKey: string;
		}): Promise<RestoreResult> {
			error = null;
			try {
				const result = await settingsApi.restoreFromProvider({ ...opts, onPhase: showPhase });
				if (opts.mode !== 'preview') {
					await reloadAfterChange();
				}
				return result;
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			} finally {
				restorePhase = null;
			}
		},

		get restoreProviders() {
			return restoreProviders;
		},

		async loadRestoreProviders(): Promise<RestoreProviderInfo[]> {
			error = null;
			const requestedFor = account;
			try {
				const providers = await settingsApi.getRestoreProviders();
				if (requestedFor === account) restoreProviders = providers;
				return providers;
			} catch (err) {
				if (requestedFor === account) error = userFacingErrorMessage(err);
				throw err;
			}
		},

		reset() {
			account++;
			settings = null;
			isLoading = false;
			error = null;
			restoreProviders = [];
			inFlight = null;
			loadFailure = null;
			discardUpload();
		},

		discardUpload
	};
}

export const settingsStore = createSettingsStore();

onSignOut(() => settingsStore.reset());
useSettingsCurrency(() => settingsStore.settings?.currencyUnit);
