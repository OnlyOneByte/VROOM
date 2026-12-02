import { browser } from '$app/env';
import type {
	UnitPreferences,
	UserSettings,
	BackupFileInfo,
	ProviderBackupList,
	RestoreProviderInfo,
	RestoreResult
} from '../types/index.js';
import { RESTORE_PART_BYTES, settingsApi } from '#lib/services/settings-api.ts';
import { themeStore } from '#lib/stores/theme.svelte.ts';
import { triggerBlobDownload } from '#lib/utils/download.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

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
	let uploaded: { file: File; uploadId: string } | null = null;

	async function fetchSettings(): Promise<void> {
		isLoading = true;
		error = null;
		loadFailure = null;
		try {
			settings = await settingsApi.getSettings();
			themeStore.reconcileServerTheme(settings.themePreference);
			isLoading = false;
		} catch (err) {
			loadFailure = err;
			error = userFacingErrorMessage(err);
			isLoading = false;
		}
	}

	async function ensureLoaded(): Promise<UserSettings> {
		if (!settings) await load();
		if (settings) return settings;
		throw loadFailure;
	}

	async function sendInParts(file: File): Promise<string> {
		uploadProgress = { sentBytes: 0, totalBytes: file.size };
		try {
			const uploadId = await settingsApi.uploadBackupInParts(file, sentBytes => {
				uploadProgress = { sentBytes, totalBytes: file.size };
			});
			uploaded = { file, uploadId };
			return uploadId;
		} finally {
			uploadProgress = null;
		}
	}

	async function restoreInParts(
		file: File,
		mode: 'preview' | 'replace' | 'merge',
		idempotencyKey: string
	): Promise<RestoreResult> {
		const reused = uploaded?.file === file ? uploaded.uploadId : null;
		try {
			const uploadId = reused ?? (await sendInParts(file));
			try {
				return await settingsApi.restoreFromUpload(uploadId, mode, idempotencyKey);
			} catch (err) {
				const expired = reused && err instanceof ApiError && err.statusCode === 404;
				if (!expired) throw err;
				return await settingsApi.restoreFromUpload(
					await sendInParts(file),
					mode,
					`${idempotencyKey}-again`
				);
			}
		} finally {
			if (mode !== 'preview') uploaded = null;
		}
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
		get error() {
			return error;
		},

		load,
		ensureLoaded,

		async update(updates: Partial<UserSettings>) {
			isLoading = true;
			error = null;
			try {
				settings = await settingsApi.updateSettings(updates);
				isLoading = false;
				return settings;
			} catch (err) {
				error = userFacingErrorMessage(err);
				isLoading = false;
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

		async uploadBackup(file: File, mode: 'preview' | 'replace' | 'merge' = 'preview') {
			error = null;
			try {
				const idempotencyKey = `restore-${mode}-${file.name}-${file.size}-${Date.now()}`;
				const result =
					file.size > RESTORE_PART_BYTES
						? await restoreInParts(file, mode, idempotencyKey)
						: await settingsApi.uploadBackup(file, mode, idempotencyKey);

				if (mode !== 'preview') {
					await reloadAfterChange();
				}
				return result;
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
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
				const result = await settingsApi.restoreFromProvider(opts);
				if (opts.mode !== 'preview') {
					await reloadAfterChange();
				}
				return result;
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		get restoreProviders() {
			return restoreProviders;
		},

		async loadRestoreProviders(): Promise<RestoreProviderInfo[]> {
			error = null;
			try {
				restoreProviders = await settingsApi.getRestoreProviders();
				return restoreProviders;
			} catch (err) {
				error = userFacingErrorMessage(err);
				throw err;
			}
		},

		reset() {
			settings = null;
			isLoading = false;
			error = null;
			restoreProviders = [];
			inFlight = null;
			loadFailure = null;
		}
	};
}

export const settingsStore = createSettingsStore();
