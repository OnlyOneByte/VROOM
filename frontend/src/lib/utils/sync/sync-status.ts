import Wifi from '@lucide/svelte/icons/wifi';
import WifiOff from '@lucide/svelte/icons/wifi-off';
import RefreshCw from '@lucide/svelte/icons/refresh-cw';
import CircleCheck from '@lucide/svelte/icons/circle-check';
import CircleAlert from '@lucide/svelte/icons/circle-exclamation-point';
import Clock from '@lucide/svelte/icons/clock';
import ServerOff from '@lucide/svelte/icons/server-off';
import TriangleAlert from '@lucide/svelte/icons/triangle-exclamation-point';
import { m } from '#lib/paraglide/messages.js';

type LucideIcon = typeof Wifi;

interface SyncStatusInfo {
	color: string;
	icon: LucideIcon;
	text: string;
}

export interface SyncStatusParams {
	isOnline: boolean;
	syncStatus: 'idle' | 'syncing' | 'error' | 'success';
	pendingCount: number;
	conflictsCount: number;
	serverReachable: boolean;
	providerNeedsAttention?: boolean;
}

export function getSyncStatusInfo(params: SyncStatusParams): SyncStatusInfo {
	const { isOnline, syncStatus, pendingCount, conflictsCount, serverReachable } = params;

	if (!isOnline) {
		return { color: 'text-destructive', icon: WifiOff, text: m.sync_offline() };
	}

	if (!serverReachable) {
		return { color: 'text-warning', icon: ServerOff, text: m.sync_unreachable() };
	}

	if (conflictsCount > 0) {
		return {
			color: 'text-warning',
			icon: CircleAlert,
			text: conflictsCount === 1 ? m.sync_conflict() : m.sync_conflicts({ count: conflictsCount })
		};
	}

	if (syncStatus === 'syncing') {
		return { color: 'text-warning', icon: RefreshCw, text: m.sync_syncing() };
	}

	if (syncStatus === 'error') {
		return { color: 'text-destructive', icon: CircleAlert, text: m.sync_failed() };
	}

	if (params.providerNeedsAttention) {
		return {
			color: 'text-warning',
			icon: TriangleAlert,
			text: m.sync_provider_attention()
		};
	}

	if (syncStatus === 'success') {
		return { color: 'text-success', icon: CircleCheck, text: m.sync_synced() };
	}

	if (pendingCount > 0) {
		return {
			color: 'text-warning',
			icon: Clock,
			text: pendingCount === 1 ? m.sync_pending_one() : m.sync_pending({ count: pendingCount })
		};
	}

	return { color: 'text-success', icon: Wifi, text: m.sync_up_to_date() };
}
