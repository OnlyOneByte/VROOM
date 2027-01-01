import { apiClient } from '#lib/services/api-client.ts';
import type { AccountSyncStatus } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import {
	backupEnabled,
	lastBackupTime,
	lastDataChangeTime,
	lastSheetsSync,
	lastSyncTime,
	providerNeedsAttention,
	sheetsSyncEnabled,
	syncAccount
} from './sync-state.svelte';

export const SYNC_RETRY_MS = 30000;
export const LOAD_FAILURES_BEFORE_RELOAD = 3;
export const RELOAD_TOAST_ID = 'sync-code-reload';
export const SYNC_WAIT_CAP_MS = 1500;

type SyncManager = Awaited<ReturnType<typeof loadSyncManager>>;

let reloadPrompted = false;
let newVersionPrompted = false;

export function promptNewVersion() {
	if (newVersionPrompted) return;
	newVersionPrompted = true;
	appStore.addNotification({
		type: 'info',
		message: 'A new version of VROOM is ready.',
		description: "Reload when you're ready. Changes waiting to sync stay on this device.",
		duration: Number.POSITIVE_INFINITY,
		toastId: RELOAD_TOAST_ID,
		action: { label: 'Reload', onClick: () => location.reload() }
	});
}

export function loadSyncManager() {
	return import('./sync-manager').then(module => {
		if (reloadPrompted) {
			reloadPrompted = false;
			if (!newVersionPrompted) appStore.dismissToast(RELOAD_TOAST_ID);
			module.syncManager.setupAutoSync();
		}
		return module.syncManager;
	});
}

export function withSyncManager(run: (manager: SyncManager) => unknown): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const loaded = loadSyncManager().then(
		manager => {
			run(manager);
		},
		error => {
			if (import.meta.env.DEV) console.error('Failed to load the sync code:', error);
		}
	);
	const capped = new Promise<void>(resolve => {
		timer = setTimeout(resolve, SYNC_WAIT_CAP_MS);
	});
	return Promise.race([loaded, capped]).finally(() => clearTimeout(timer));
}

function promptReload() {
	reloadPrompted = true;
	if (newVersionPrompted) return;
	appStore.addNotification({
		type: 'warning',
		message: "Couldn't load part of VROOM.",
		description: 'Reload to keep syncing your changes. They are saved on this device.',
		duration: Number.POSITIVE_INFINITY,
		toastId: RELOAD_TOAST_ID,
		action: { label: 'Reload', onClick: () => location.reload() }
	});
}

export function startAutoSync(): () => void {
	let stopped = false;
	let loading = false;
	let failures = 0;
	const stop = () => {
		stopped = true;
		clearInterval(timer);
		window.removeEventListener('online', attempt);
	};
	function attempt() {
		if (stopped || loading) return;
		loading = true;
		loadSyncManager().then(
			manager => {
				loading = false;
				if (stopped) return;
				stop();
				manager.setupAutoSync();
			},
			() => {
				loading = false;
				if (stopped || !onlineStatus.current) return;
				failures += 1;
				if (failures < LOAD_FAILURES_BEFORE_RELOAD) return;
				stop();
				promptReload();
			}
		);
	}
	const timer = setInterval(attempt, SYNC_RETRY_MS);
	window.addEventListener('online', attempt);
	attempt();
	return stop;
}

let statusRequests = 0;
let appliedStatusRequest = 0;

export async function fetchLastSyncTime(): Promise<void> {
	const requestedFor = syncAccount();
	const request = ++statusRequests;
	try {
		const result = await apiClient.get<AccountSyncStatus>('/sync/status');

		if (result && requestedFor === syncAccount() && request > appliedStatusRequest) {
			appliedStatusRequest = request;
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
