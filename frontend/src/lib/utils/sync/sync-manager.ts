import { onlineStatus, syncState, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import {
	syncConfig,
	syncConflicts,
	lastSyncTime,
	lastBackupTime,
	lastSheetsSync,
	lastDataChangeTime,
	backupEnabled,
	sheetsSyncEnabled,
	providerNeedsAttention,
	type SyncConflict,
	type SyncConfig
} from './sync-state.svelte';
import {
	clearNeedsAttention,
	noteSyncError,
	clearSyncedExpenses,
	getNeedsAttentionExpenses,
	getPendingExpenses,
	INCOMPLETE_FUEL_REASON,
	isIncompleteFuelExpense,
	loadOfflineExpenses,
	refreshOfflineQueue,
	onOfflineQueueLoaded,
	loadPendingPhotos,
	markExpenseAsSynced,
	markExpenseNeedsAttention,
	removeOfflineExpense,
	offlineExpenseToBackend,
	savePendingPhotos,
	type OfflineExpense
} from '../offline-storage';
import {
	ApiError,
	extractErrorMessage,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import { classifySyncFailure, type SyncFailureKind } from './classify-failure';
import { apiClient } from '#lib/services/api-client.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { userTimeZone } from '#lib/services/analytics-api.ts';
import { fromBackendExpense } from '#lib/services/api-transformer.ts';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import { browser } from '$app/env';
import { announceDroppedChange, announceSaveFailure, clearSaveFailure } from './announce-failure';
import { rememberSynced } from './recently-synced.svelte';

export type { SyncConflict, SyncConfig };
export {
	syncConfig,
	syncConflicts,
	lastSyncTime,
	lastBackupTime,
	lastSheetsSync,
	lastDataChangeTime,
	backupEnabled,
	sheetsSyncEnabled,
	providerNeedsAttention
};

interface SyncResult {
	success: boolean;
	synced: number;
	failed: number;
	needsAttention: number;
	conflicts: SyncConflict[];
	errors: string[];
}

export async function fetchLastSyncTime(): Promise<void> {
	try {
		const result = await apiClient.get<{
			lastSyncDate?: string;
			lastBackupDate?: string;
			lastDataChangeDate?: string;
			sheetsSyncEnabled?: boolean;
			providerNeedsAttention?: boolean;
			backupEnabled?: boolean;
		}>('/sync/status');

		if (result) {
			const syncDate = result.lastSyncDate ? new Date(result.lastSyncDate) : null;
			const backupDate = result.lastBackupDate ? new Date(result.lastBackupDate) : null;
			const changeDate = result.lastDataChangeDate ? new Date(result.lastDataChangeDate) : null;

			lastSheetsSync.current = syncDate;
			lastBackupTime.current = backupDate;
			lastDataChangeTime.current = changeDate;
			sheetsSyncEnabled.current = result.sheetsSyncEnabled || false;
			providerNeedsAttention.current = result.providerNeedsAttention === true;
			backupEnabled.current = result.backupEnabled || false;

			let mostRecentSync: Date | null = null;
			if (syncDate && backupDate) {
				mostRecentSync = syncDate > backupDate ? syncDate : backupDate;
			} else if (syncDate) {
				mostRecentSync = syncDate;
			} else if (backupDate) {
				mostRecentSync = backupDate;
			}

			if (mostRecentSync) {
				lastSyncTime.current = mostRecentSync;
			}
		}
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to fetch last sync time:', error);
	}
}

const AMOUNT_EPSILON = 0.005;
const AUTO_SYNC_DELAY_MS = 2000;
const AUTO_SYNC_RETRY_BASE_MS = 30_000;
const AUTO_SYNC_RETRY_MAX_MS = 15 * 60_000;
const MAX_PARALLEL_VEHICLES = 4;
const SIGN_IN_TO_SYNC = 'Sign in to sync this entry';

function groupByVehicle(expenses: OfflineExpense[]): OfflineExpense[][] {
	const groups = new Map<string, OfflineExpense[]>();
	for (const expense of expenses) {
		const group = groups.get(expense.vehicleId);
		if (group) group.push(expense);
		else groups.set(expense.vehicleId, [expense]);
	}
	return [...groups.values()];
}

function toEpochSeconds(date: string): number {
	return Math.floor(new Date(date).getTime() / 1000);
}

function serverCopyDiffers(local: OfflineExpense, server: BackendExpenseResponse): boolean {
	const sent = offlineExpenseToBackend(local);
	const sameTags =
		JSON.stringify([...sent.tags].sort()) === JSON.stringify([...(server.tags ?? [])].sort());
	const fuelMatches =
		sent.category !== 'fuel' ||
		((sent.mileage ?? null) === (server.mileage ?? null) &&
			(sent.volume ?? null) === (server.volume ?? null) &&
			(sent.fuelType ?? null) === (server.fuelType ?? null));
	return !(
		Math.abs(sent.expenseAmount - server.expenseAmount) < AMOUNT_EPSILON &&
		toEpochSeconds(sent.date) === toEpochSeconds(server.date) &&
		sent.vehicleId === server.vehicleId &&
		sent.category === server.category &&
		sameTags &&
		(sent.description || '') === (server.description || '') &&
		(sent.location || '') === (server.location || '') &&
		(sent.sourceId ?? null) === (server.sourceId ?? null) &&
		fuelMatches
	);
}

type SingleSyncResult = {
	success: boolean;
	conflict?: SyncConflict;
	error?: string;
	failureKind?: SyncFailureKind;
	serverId?: string;
	userMessage?: string;
	dropped?: string;
};

const NO_ACCESS_REASON = "You no longer have access to this expense, so the change wasn't kept.";
const GONE_REASON = "This expense was deleted, so the change wasn't kept.";

function statusOf(error: unknown): number | undefined {
	return error instanceof ApiError ? error.statusCode : undefined;
}

function droppedReason(
	change: OfflineExpense,
	status: number | undefined
): string | null | undefined {
	if (status === 403) return NO_ACCESS_REASON;
	if (status === 404) return change.op === 'delete' ? null : GONE_REASON;
	return undefined;
}

function failureOf(error: unknown): SingleSyncResult {
	return {
		success: false,
		failureKind: classifySyncFailure(error),
		error: extractErrorMessage(error, 'Unknown error'),
		userMessage: userFacingErrorMessage(error)
	};
}

function settleFailedChange(change: OfflineExpense, error: unknown): SingleSyncResult {
	const dropped = droppedReason(change, statusOf(error));
	if (dropped === null) return { success: true, serverId: change.serverId };
	if (dropped) return { success: false, dropped };
	return failureOf(error);
}

const SEND_ORDER = { create: 0, update: 1, delete: 2 } as const;

function inSendOrder(expenses: OfflineExpense[]): OfflineExpense[] {
	return [...expenses].sort((a, b) => SEND_ORDER[a.op ?? 'create'] - SEND_ORDER[b.op ?? 'create']);
}

function sendChange(change: OfflineExpense, expectedUpdatedAt: string | undefined) {
	const path = `/expenses/${encodeURIComponent(change.serverId ?? '')}`;
	if (change.op === 'delete') {
		const query = expectedUpdatedAt
			? `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`
			: '';
		return apiClient.delete(`${path}${query}`);
	}
	return apiClient.put<BackendExpenseResponse>(path, {
		...offlineExpenseToBackend(change, { clearEmptyFields: true }),
		...(expectedUpdatedAt && { expectedUpdatedAt }),
		timeZone: userTimeZone()
	});
}

function conflictWith(local: OfflineExpense, server: BackendExpenseResponse): SyncConflict {
	return { id: local.id, localExpense: local, serverExpense: fromBackendExpense(server) };
}

function wasEditedOnServer(row: BackendExpenseResponse): boolean {
	return !!row.createdAt && !!row.updatedAt && row.createdAt !== row.updatedAt;
}

async function uploadPhotosInOrder(clientId: string, serverId: string): Promise<void> {
	const photos = await loadPendingPhotos(clientId);
	for (const [index, photo] of photos.entries()) {
		await expenseApi.uploadPhoto('expense', serverId, photo);
		await savePendingPhotos(clientId, photos.slice(index + 1));
	}
}

function retryableExpenses(): OfflineExpense[] {
	const conflicted = new Set(syncConflicts.current.map(conflict => conflict.localExpense.id));
	return getPendingExpenses().filter(expense => !conflicted.has(expense.id));
}

class SyncManager {
	private retryCount = new Map<string, number>();
	private photoUploads = new Map<string, Promise<void>>();
	private syncInProgress = false;
	private autoSyncSetup = false;
	private autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
	private autoSyncAttempt = 0;

	async syncAll(options: { skipConflicted?: boolean } = {}): Promise<SyncResult> {
		if (this.syncInProgress) {
			throw new Error('Sync already in progress');
		}

		if (!onlineStatus.current) {
			throw new Error('Cannot sync while offline');
		}

		this.syncInProgress = true;
		syncState.current = 'syncing';

		try {
			await refreshOfflineQueue();
			const pendingExpenses = options.skipConflicted ? retryableExpenses() : getPendingExpenses();
			const result = await this.syncExpenses(inSendOrder(pendingExpenses));

			await clearSyncedExpenses();

			if (result.success && result.conflicts.length === 0) {
				lastSyncTime.current = new Date();
				syncState.current = 'success';
			} else if (result.conflicts.length > 0) {
				syncConflicts.current = result.conflicts;
				syncState.current = 'error';
			} else {
				syncState.current = 'error';
			}

			setTimeout(() => {
				if (syncState.current !== 'syncing') {
					syncState.current = 'idle';
				}
			}, 3000);

			return result;
		} finally {
			this.syncInProgress = false;
			this.continueAutoSync();
		}
	}

	async retryParked(): Promise<SyncResult> {
		if (this.syncInProgress) {
			throw new Error('Sync already in progress');
		}

		if (!onlineStatus.current) {
			throw new Error('Cannot sync while offline');
		}

		for (const expense of getNeedsAttentionExpenses()) {
			await clearNeedsAttention(expense.id);
		}

		return this.syncAll();
	}

	private async syncExpenses(expenses: OfflineExpense[]): Promise<SyncResult> {
		const result: SyncResult = {
			success: true,
			synced: 0,
			failed: 0,
			needsAttention: 0,
			conflicts: [],
			errors: []
		};

		const groups = groupByVehicle(expenses);
		let signedOut = false;
		const replayGroups = async (): Promise<void> => {
			for (let group = groups.shift(); group; group = groups.shift()) {
				for (const expense of group) {
					if (signedOut) {
						result.failed++;
						result.errors.push(SIGN_IN_TO_SYNC);
						continue;
					}
					if ((await this.replayExpense(expense, result)) === 'auth') signedOut = true;
				}
			}
		};
		const lanes = Math.min(MAX_PARALLEL_VEHICLES, groups.length);
		await Promise.all(Array.from({ length: lanes }, replayGroups));

		result.success = result.failed === 0 && result.conflicts.length === 0;
		return result;
	}

	private async replayExpense(
		expense: OfflineExpense,
		result: SyncResult
	): Promise<SyncFailureKind | undefined> {
		const config = syncConfig.current;
		try {
			const syncResult = await this.syncSingleExpense(expense);

			if (syncResult.success) {
				result.synced++;
				await markExpenseAsSynced(expense.id, syncResult.serverId);
				if (!expense.op) {
					rememberSynced({
						...expense,
						...(syncResult.serverId && { serverId: syncResult.serverId })
					});
				}
				clearSaveFailure(expense.id);
				this.retryCount.delete(expense.id);
			} else if (syncResult.conflict) {
				result.conflicts.push(syncResult.conflict);
			} else if (syncResult.dropped) {
				await this.dropChange(expense, syncResult.dropped);
				result.errors.push(syncResult.dropped);
			} else if (syncResult.failureKind === 'terminal') {
				const reason = syncResult.error || 'Entry needs attention';
				await this.recordFailure(expense.id, reason, { park: true, serverId: syncResult.serverId });
				this.retryCount.delete(expense.id);
				result.needsAttention++;
				result.errors.push(reason);
			} else if (syncResult.failureKind === 'auth') {
				result.failed++;
				result.errors.push(syncResult.error || SIGN_IN_TO_SYNC);
				await this.recordFailure(expense.id, SIGN_IN_TO_SYNC);
			} else {
				result.failed++;
				result.errors.push(syncResult.error || 'Unknown error');
				await this.recordFailure(
					expense.id,
					syncResult.userMessage || syncResult.error || 'Unknown error'
				);

				const retries = this.retryCount.get(expense.id) || 0;
				if (retries < config.maxRetries) {
					this.retryCount.set(expense.id, retries + 1);
					setTimeout(
						() => {
							this.retrySingleExpense(expense);
						},
						config.retryDelay * Math.pow(2, retries)
					);
				}
			}
			return syncResult.failureKind;
		} catch (error) {
			result.failed++;
			result.errors.push(`Failed to sync expense ${expense.id}: ${error}`);
			return undefined;
		}
	}

	private async sendQueuedChange(change: OfflineExpense): Promise<SingleSyncResult> {
		try {
			await sendChange(change, change.baseUpdatedAt);
			return { success: true, serverId: change.serverId };
		} catch (error) {
			if (statusOf(error) === 409) return this.changeConflict(change);
			return settleFailedChange(change, error);
		}
	}

	private async changeConflict(change: OfflineExpense): Promise<SingleSyncResult> {
		try {
			const server = await apiClient.get<BackendExpenseResponse>(
				`/expenses/${encodeURIComponent(change.serverId ?? '')}`
			);
			return { success: false, conflict: conflictWith(change, server) };
		} catch (error) {
			return settleFailedChange(change, error);
		}
	}

	private async dropChange(change: OfflineExpense, reason: string): Promise<void> {
		this.retryCount.delete(change.id);
		await removeOfflineExpense(change.id);
		announceDroppedChange(change, reason);
	}

	private async syncSingleExpense(expense: OfflineExpense): Promise<SingleSyncResult> {
		if (expense.op) return this.sendQueuedChange(expense);
		try {
			let serverId = expense.serverId;
			if (!serverId) {
				if (isIncompleteFuelExpense(expense)) {
					return { success: false, failureKind: 'terminal', error: INCOMPLETE_FUEL_REASON };
				}

				const saved = await this.postExpense(expense);
				if (wasEditedOnServer(saved) && serverCopyDiffers(expense, saved)) {
					return { success: false, conflict: conflictWith(expense, saved) };
				}
				serverId = saved.id;
			}

			return await this.deliverQueuedPhotos(expense, serverId);
		} catch (error) {
			return failureOf(error);
		}
	}

	private async deliverQueuedPhotos(
		expense: OfflineExpense,
		serverId: string
	): Promise<SingleSyncResult> {
		try {
			await this.uploadQueuedPhotos(expense, serverId);
			return { success: true, serverId };
		} catch (error) {
			if (classifySyncFailure(error) !== 'terminal') throw error;
			return {
				success: false,
				failureKind: 'terminal',
				error: `A photo couldn't be uploaded: ${extractErrorMessage(error, 'Unknown error')}`,
				serverId
			};
		}
	}

	private postExpense(expense: OfflineExpense) {
		return apiClient.post<BackendExpenseResponse>('/expenses', {
			...offlineExpenseToBackend(expense),
			clientId: expense.clientId,
			timeZone: userTimeZone()
		});
	}

	private async keepLocalCopy(expense: OfflineExpense, serverId: string): Promise<string> {
		try {
			return (await this.overwriteServerCopy(expense, serverId)).id;
		} catch (error) {
			if (!(error instanceof ApiError && error.statusCode === 404)) throw error;
			const recreated = await this.postExpense(expense);
			if (recreated.id === serverId) throw error;
			return recreated.id;
		}
	}

	private overwriteServerCopy(expense: OfflineExpense, serverId: string) {
		return apiClient.put<BackendExpenseResponse>(`/expenses/${serverId}`, {
			...offlineExpenseToBackend(expense, { clearEmptyFields: true }),
			...(!expense.sourceId && { sourceType: null, sourceId: null }),
			timeZone: userTimeZone()
		});
	}

	private uploadQueuedPhotos(expense: OfflineExpense, serverId: string): Promise<void> {
		const clientId = expense.clientId;
		if (!clientId) return Promise.resolve();
		const inFlight = this.photoUploads.get(clientId);
		if (inFlight) return inFlight;
		const upload = uploadPhotosInOrder(clientId, serverId).finally(() =>
			this.photoUploads.delete(clientId)
		);
		this.photoUploads.set(clientId, upload);
		return upload;
	}

	private async retrySingleExpense(queued: OfflineExpense): Promise<void> {
		if (!onlineStatus.current) return;

		await refreshOfflineQueue();
		const expense = getPendingExpenses().find(e => e.id === queued.id);
		if (!expense) return;

		try {
			const result = await this.syncSingleExpense(expense);
			if (result.success) {
				await markExpenseAsSynced(expense.id, result.serverId);
				if (!expense.op) {
					rememberSynced({ ...expense, ...(result.serverId && { serverId: result.serverId }) });
				}
				clearSaveFailure(expense.id);
				this.retryCount.delete(expense.id);
				const currentExpenses = offlineExpenseQueue.current;

				offlineExpenseQueue.current = currentExpenses.map(e =>
					e.id === expense.id ? { ...e, synced: true } : e
				);
			} else if (result.conflict) {
				this.retryCount.delete(expense.id);

				const already = syncConflicts.current.some(
					c => c.localExpense.id === result.conflict?.localExpense.id
				);

				if (!already) {
					syncConflicts.current = [...syncConflicts.current, result.conflict];
					syncState.current = 'error';
				}
			} else if (result.dropped) {
				await this.dropChange(expense, result.dropped);
			} else if (result.failureKind === 'terminal') {
				await this.recordFailure(expense.id, result.error || 'Entry needs attention', {
					park: true,
					serverId: result.serverId
				});
				this.retryCount.delete(expense.id);
			} else {
				await this.recordFailure(expense.id, result.userMessage || result.error || 'Unknown error');
			}
		} catch (error) {
			if (import.meta.env.DEV) console.error('Retry failed for expense:', expense.id, error);
		}
	}

	async resolveConflict(
		conflict: SyncConflict,
		resolution: 'keep_local' | 'keep_server'
	): Promise<boolean> {
		const local = conflict.localExpense;
		if (local.op) return this.resolveChangeConflict(conflict, resolution);
		try {
			const serverId =
				resolution === 'keep_local'
					? await this.keepLocalCopy(local, conflict.serverExpense.id)
					: conflict.serverExpense.id;
			const delivered = await this.deliverQueuedPhotos(local, serverId);
			if (delivered.success) {
				await markExpenseAsSynced(local.id);
			} else {
				await this.recordFailure(local.id, delivered.error ?? 'Entry needs attention', {
					park: true,
					serverId
				});
			}
			return true;
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to resolve conflict:', error);
			if (!(error instanceof ApiError && error.statusCode === 400)) return false;
			await this.recordFailure(local.id, extractErrorMessage(error, 'Entry needs attention'), {
				park: true
			});
			return true;
		}
	}

	private async resolveChangeConflict(
		conflict: SyncConflict,
		resolution: 'keep_local' | 'keep_server'
	): Promise<boolean> {
		const change = conflict.localExpense;
		try {
			if (resolution === 'keep_local') await sendChange(change, conflict.serverExpense.updatedAt);
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to resolve conflict:', error);
			if (statusOf(error) === 409) return false;
			const settled = settleFailedChange(change, error);
			if (settled.dropped) {
				await this.dropChange(change, settled.dropped);
				return true;
			}
			if (!settled.success) {
				if (settled.failureKind !== 'terminal') return false;
				await this.recordFailure(change.id, settled.error ?? 'Entry needs attention', {
					park: true,
					serverId: change.serverId
				});
				return true;
			}
		}
		await markExpenseAsSynced(change.id);
		return true;
	}

	setupAutoSync(): void {
		if (this.autoSyncSetup) return;
		this.autoSyncSetup = true;

		fetchLastSyncTime();

		if (!browser) return;

		const startIfPending = () => {
			if (onlineStatus.current && getPendingExpenses().length > 0) this.restartAutoSync();
		};
		startIfPending();
		onOfflineQueueLoaded(startIfPending);

		window.addEventListener('online', () => {
			fetchLastSyncTime();
			this.restartAutoSync();
		});

		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') this.restartAutoSync();
		});
	}

	private restartAutoSync(): void {
		this.autoSyncAttempt = 0;
		this.scheduleAutoSync(AUTO_SYNC_DELAY_MS);
	}

	private scheduleAutoSync(delay: number): void {
		if (this.autoSyncTimer) clearTimeout(this.autoSyncTimer);
		this.autoSyncTimer = setTimeout(() => {
			this.autoSyncTimer = null;
			void this.runAutoSync();
		}, delay);
	}

	requestAutoSync(): void {
		this.continueAutoSync();
	}

	syncSoon(): void {
		if (!onlineStatus.current) return;
		if (this.syncInProgress) {
			this.scheduleAutoSync(AUTO_SYNC_DELAY_MS);
			return;
		}
		this.syncAll({ skipConflicted: true }).catch(error => {
			if (import.meta.env.DEV) console.error('Sync failed:', error);
		});
	}

	private async recordFailure(
		id: string,
		reason: string,
		options: { park?: boolean; serverId?: string | undefined } = {}
	): Promise<void> {
		const before = loadOfflineExpenses().find(entry => entry.id === id);
		if (options.park) await markExpenseNeedsAttention(id, reason, options.serverId);
		else await noteSyncError(id, reason);
		const after = loadOfflineExpenses().find(entry => entry.id === id);
		const firstFailure = !before?.lastError && !before?.needsAttention;
		const nowRefused = !!options.park && !before?.needsAttention;
		if (before && after && (firstFailure || nowRefused)) {
			announceSaveFailure(after, reason, () => this.retryEntry(id));
		}
	}

	retryEntry(id: string): void {
		clearSaveFailure(id);
		this.retryCount.delete(id);
		void clearNeedsAttention(id).then(() => this.syncSoon());
	}

	private continueAutoSync(): void {
		if (!this.autoSyncSetup) return;
		if (!onlineStatus.current || retryableExpenses().length === 0) {
			this.autoSyncAttempt = 0;
			return;
		}
		if (this.autoSyncTimer) return;
		const delay = Math.min(
			AUTO_SYNC_RETRY_BASE_MS * 2 ** this.autoSyncAttempt,
			AUTO_SYNC_RETRY_MAX_MS
		);
		this.autoSyncAttempt++;
		this.scheduleAutoSync(delay);
	}

	private async runAutoSync(): Promise<void> {
		if (!onlineStatus.current || retryableExpenses().length === 0) return;
		if (this.syncInProgress) {
			this.scheduleAutoSync(AUTO_SYNC_DELAY_MS);
			return;
		}

		try {
			await this.syncAll({ skipConflicted: true });
		} catch (error) {
			if (import.meta.env.DEV) console.error('Auto-sync failed:', error);
		}
	}
}

export const syncManager = new SyncManager();
