import { onlineStatus, syncState } from '#lib/stores/offline.svelte.ts';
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
	syncAccount,
	type SyncConflict,
	type SyncConfig
} from './sync-state.svelte';
import {
	clearNeedsAttention,
	clearSyncedExpenses,
	getNeedsAttentionExpenses,
	getPendingExpenses,
	refreshOfflineQueue,
	onOfflineQueueLoaded,
	getParkedChanges,
	type OfflineExpenseChange
} from '#lib/utils/sync/expense-outbox.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { sweepUnqueuedPhotos } from '#lib/utils/sync/outbox-photos.ts';
import { browser } from '$app/env';
import { clearSaveFailure } from './announce-failure';
import { expenseDelivery, retryableExpenses, sendableChanges } from './expense-delivery';
import { sendExpensesWith } from './expense-queue';
import { fetchLastSyncTime } from './sync-loader';
import { onAutoSyncRequest } from './auto-sync-request';
import { outboxQueue } from './outbox-queues';
import {
	COUNTED_KINDS,
	OUTBOXES,
	OUTBOX_KINDS,
	emptyResult,
	noteQueued,
	queuedCount,
	queuedRows,
	type OutboxKind,
	type SyncResult
} from './outboxes';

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
	providerNeedsAttention,
	fetchLastSyncTime
};

const AUTO_SYNC_DELAY_MS = 2000;
const AUTO_SYNC_RETRY_BASE_MS = 30_000;
const AUTO_SYNC_RETRY_MAX_MS = 15 * 60_000;

function hasRetryableWork(): boolean {
	return retryableExpenses().length > 0 || sendableChanges().length > 0 || queuedRows() > 0;
}

class SyncManager {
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
			const owner = currentOfflineQueueOwner();
			const run = { result: emptyResult(), skipConflicted: options.skipConflicted ?? false, owner };
			const { result } = run;
			for (const kind of OUTBOX_KINDS) {
				if (OUTBOXES[kind].counted && queuedCount(kind) === 0) continue;
				if (!(await (await outboxQueue(kind)).send(run))) result[`${kind}Unsent`] = true;
			}
			result.success =
				result.failed === 0 &&
				!OUTBOX_KINDS.some(kind => result[`${kind}Unsent`]) &&
				result.conflicts.length === 0;

			await clearSyncedExpenses();

			if (currentOfflineQueueOwner() !== owner) {
				syncState.current = 'idle';
				return { ...emptyResult(), success: false };
			}
			if (result.success && result.conflicts.length === 0) {
				lastSyncTime.current = new Date();
				syncState.current = 'success';
				void sweepUnqueuedPhotos();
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

		for (const entry of [...getNeedsAttentionExpenses(), ...getParkedChanges()]) {
			await clearNeedsAttention(entry.id);
		}

		return this.syncAll();
	}

	async resolveConflict(
		conflict: SyncConflict,
		resolution: 'keep_local' | 'keep_server'
	): Promise<boolean> {
		if (conflict.change) return this.resolveChangeConflict(conflict, conflict.change, resolution);
		return expenseDelivery.resolveCreateConflict(conflict, resolution);
	}

	private async resolveChangeConflict(
		conflict: SyncConflict,
		change: OfflineExpenseChange,
		resolution: 'keep_local' | 'keep_server'
	): Promise<boolean> {
		const { resolveChangeConflict } = await import('./sync-changes');
		const resolved = await resolveChangeConflict(conflict, change, resolution);
		if (resolved) {
			setTimeout(() => {
				if (hasRetryableWork()) this.syncSoon();
			}, 0);
		}
		return resolved;
	}

	setupAutoSync(): void {
		if (this.autoSyncSetup) return;
		this.autoSyncSetup = true;

		fetchLastSyncTime();

		if (!browser) return;

		const startIfPending = () => {
			const pending =
				getPendingExpenses().length > 0 || sendableChanges(false).length > 0 || queuedRows() > 0;
			if (onlineStatus.current && pending) this.restartAutoSync();
		};
		const count = (kind: OutboxKind, owner: string) =>
			void updateOutbox(OUTBOXES[kind].key(owner), () => null).then(
				rows => {
					if (currentOfflineQueueOwner() !== owner) return;
					noteQueued(kind, rows.length);
					startIfPending();
				},
				() => undefined
			);
		const checkPending = () => {
			const owner = currentOfflineQueueOwner();
			startIfPending();
			if (owner) for (const kind of COUNTED_KINDS) count(kind, owner);
		};
		checkPending();
		let statusFor = syncAccount();
		onOfflineQueueLoaded(() => {
			if (currentOfflineQueueOwner()) checkPending();
			else for (const kind of OUTBOX_KINDS) noteQueued(kind, 0);
			if (statusFor === syncAccount() || !currentOfflineQueueOwner()) return;
			statusFor = syncAccount();
			if (onlineStatus.current) fetchLastSyncTime();
		});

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

	retryEntry(id: string): void {
		clearSaveFailure(id);
		expenseDelivery.forgetRetries(id);
		void clearNeedsAttention(id).then(() => this.syncSoon());
	}

	private continueAutoSync(): void {
		if (!this.autoSyncSetup) return;
		if (!onlineStatus.current || !hasRetryableWork()) {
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
		if (!onlineStatus.current || !hasRetryableWork()) return;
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
expenseDelivery.retry = id => syncManager.retryEntry(id);
onAutoSyncRequest(() => syncManager.requestAutoSync());
sendExpensesWith(run => expenseDelivery.send(run));
