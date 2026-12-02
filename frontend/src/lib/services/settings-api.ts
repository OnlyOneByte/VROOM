import type {
	BackupFileInfo,
	BackupOrchestratorResult,
	PhotoRestoreStatus,
	ProviderBackupList,
	RestoreProviderInfo,
	RestoreResult,
	UserSettings
} from '#lib/types/settings.ts';
import { ApiError, NetworkError, RequestTimeoutError } from '#lib/utils/error-handling.ts';
import { apiClient } from './api-client';

export const RESTORE_TIMEOUT_MS = 25 * 60 * 1000;

export const RESTORE_PART_BYTES = 50 * 1024 * 1024;

export const RESTORE_POLL_MS = 2000;

export type RestorePhase = 'downloading' | 'reading' | 'restoring' | 'photos';

type PhaseListener = (phase: RestorePhase) => void;

interface RestoreUpload {
	uploadId: string;
	partMaxBytes: number;
}

interface RestoreJob {
	jobId: string;
	state: 'running' | 'done' | 'failed';
	phase: RestorePhase | null;
	result?: RestoreResult;
	error?: { status: number; code: string; message: string; details?: Record<string, unknown> };
}

const RUN_AS_A_JOB = { Prefer: 'respond-async' };
const PROXY_GAVE_UP = new Set([502, 503, 504, 524]);

async function withRestoreDeadline<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new RequestTimeoutError()), RESTORE_TIMEOUT_MS);
	try {
		return await run(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(timer);
				reject(signal.reason);
			},
			{ once: true }
		);
	});
}

const isJob = (answer: unknown): answer is RestoreJob =>
	typeof answer === 'object' && answer !== null && 'jobId' in answer && 'state' in answer;

async function nextLook(jobId: string, signal: AbortSignal): Promise<RestoreJob | null> {
	try {
		return await apiClient.get<RestoreJob>(`/sync/restore/jobs/${jobId}`, { signal });
	} catch (err) {
		if (err instanceof ApiError && err.statusCode === 404) {
			throw new ApiError(
				'The server lost track of this restore, for example because it restarted. Check your data before trying again.',
				410,
				undefined,
				'RESTORE_JOB_LOST'
			);
		}
		const proxyGaveUp =
			err instanceof NetworkError ||
			(err instanceof ApiError && PROXY_GAVE_UP.has(err.statusCode ?? 0));
		if (proxyGaveUp && !signal.aborted) return null;
		throw err;
	}
}

function restoreAsJob(
	start: (signal: AbortSignal) => Promise<RestoreResult | RestoreJob>,
	onPhase?: PhaseListener
): Promise<RestoreResult> {
	return withRestoreDeadline(async signal => {
		const answer = await start(signal);
		if (!isJob(answer)) return answer;
		let job = answer;
		for (;;) {
			if (job.state === 'done') return job.result as RestoreResult;
			if (job.state === 'failed') {
				const error = job.error ?? { status: 500, code: 'INTERNAL_ERROR', message: '' };
				throw new ApiError(error.message, error.status, error.details, error.code);
			}
			if (job.phase) onPhase?.(job.phase);
			await pause(RESTORE_POLL_MS, signal);
			job = (await nextLook(job.jobId, signal)) ?? job;
		}
	});
}

export const settingsApi = {
	async getSettings(): Promise<UserSettings> {
		return apiClient.get<UserSettings>('/settings');
	},

	async updateSettings(updates: Partial<UserSettings>): Promise<UserSettings> {
		return apiClient.put<UserSettings>('/settings', updates);
	},

	async resumeSheetsBackups(providerId: string): Promise<void> {
		await apiClient.post(`/sync/sheets/${encodeURIComponent(providerId)}/resume`, {});
	},

	async executeSync(
		syncTypes: 'backup'[],
		force = false,
		providerIds?: string[]
	): Promise<BackupOrchestratorResult> {
		return apiClient.post<BackupOrchestratorResult>('/sync', {
			syncTypes,
			force,
			...(providerIds && { providerIds })
		});
	},

	async listBackupsFromProvider(providerId: string): Promise<BackupFileInfo[]> {
		return apiClient.get<BackupFileInfo[]>(
			`/sync/backups/providers?providerId=${encodeURIComponent(providerId)}`
		);
	},

	async listAllBackups(): Promise<ProviderBackupList[]> {
		return apiClient.get<ProviderBackupList[]>('/sync/backups/providers');
	},

	async restoreFromProvider(opts: {
		providerId: string;
		sourceType: 'zip' | 'sheets';
		mode: 'preview' | 'replace' | 'merge';
		fileRef?: string;
		idempotencyKey: string;
		onPhase?: PhaseListener;
	}): Promise<RestoreResult> {
		const body: Record<string, string> =
			opts.sourceType === 'zip'
				? {
						providerId: opts.providerId,
						sourceType: 'zip',
						fileRef: opts.fileRef!,
						mode: opts.mode
					}
				: { providerId: opts.providerId, sourceType: 'sheets', mode: opts.mode };

		return restoreAsJob(
			signal =>
				apiClient.post<RestoreResult | RestoreJob>('/sync/restore/from-provider', body, {
					headers: { 'Idempotency-Key': opts.idempotencyKey, ...RUN_AS_A_JOB },
					signal
				}),
			opts.onPhase
		);
	},

	async getRestoreProviders(): Promise<RestoreProviderInfo[]> {
		return apiClient.get<RestoreProviderInfo[]>('/sync/restore/providers');
	},

	async downloadBackup(options: { photos?: boolean } = {}): Promise<Response> {
		return apiClient.raw(`/sync/backups/download${options.photos ? '?photos=1' : ''}`);
	},

	async getPhotoRestore(): Promise<PhotoRestoreStatus | null> {
		return apiClient.get<PhotoRestoreStatus | null>('/sync/restore/photos');
	},

	async uploadBackup(
		file: File,
		mode: 'preview' | 'replace' | 'merge',
		idempotencyKey: string,
		onPhase?: PhaseListener
	): Promise<RestoreResult> {
		const formData = new FormData();
		formData.append('file', file);
		formData.append('mode', mode);

		return restoreAsJob(
			signal =>
				apiClient.post<RestoreResult | RestoreJob>('/sync/restore/from-backup', formData, {
					headers: { 'Idempotency-Key': idempotencyKey, ...RUN_AS_A_JOB },
					signal
				}),
			onPhase
		);
	},

	async uploadBackupInParts(
		file: File,
		options: {
			signal?: AbortSignal;
			onStarted?: (uploadId: string) => void;
			onSent?: (sentBytes: number) => void;
		} = {}
	): Promise<string> {
		const { signal } = options;
		const upload = await apiClient.post<RestoreUpload>(
			'/sync/restore/uploads',
			{ size: file.size },
			{ signal }
		);
		options.onStarted?.(upload.uploadId);
		const partBytes = Math.min(upload.partMaxBytes, RESTORE_PART_BYTES);
		for (let part = 0; part * partBytes < file.size; part++) {
			const end = Math.min((part + 1) * partBytes, file.size);
			await apiClient.put(
				`/sync/restore/uploads/${upload.uploadId}/parts/${part}`,
				file.slice(part * partBytes, end),
				{ signal }
			);
			options.onSent?.(end);
		}
		return upload.uploadId;
	},

	async cancelUpload(uploadId: string): Promise<void> {
		await apiClient.delete(`/sync/restore/uploads/${uploadId}`);
	},

	async restoreFromUpload(
		uploadId: string,
		mode: 'preview' | 'replace' | 'merge',
		idempotencyKey: string,
		onPhase?: PhaseListener
	): Promise<RestoreResult> {
		return restoreAsJob(
			signal =>
				apiClient.post<RestoreResult | RestoreJob>(
					`/sync/restore/uploads/${uploadId}/restore`,
					{ mode },
					{ headers: { 'Idempotency-Key': idempotencyKey, ...RUN_AS_A_JOB }, signal }
				),
			onPhase
		);
	}
};
