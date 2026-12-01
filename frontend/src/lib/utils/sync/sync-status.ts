import Wifi from '@lucide/svelte/icons/wifi';
import WifiOff from '@lucide/svelte/icons/wifi-off';
import RefreshCw from '@lucide/svelte/icons/refresh-cw';
import CircleCheck from '@lucide/svelte/icons/circle-check';
import CircleAlert from '@lucide/svelte/icons/circle-exclamation-point';
import Clock from '@lucide/svelte/icons/clock';
import ServerOff from '@lucide/svelte/icons/server-off';
import TriangleAlert from '@lucide/svelte/icons/triangle-exclamation-point';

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
		return { color: 'text-destructive', icon: WifiOff, text: 'Offline' };
	}

	if (!serverReachable) {
		return { color: 'text-warning', icon: ServerOff, text: "Can't reach VROOM" };
	}

	if (conflictsCount > 0) {
		return {
			color: 'text-warning',
			icon: CircleAlert,
			text: `${conflictsCount} conflict${conflictsCount > 1 ? 's' : ''}`
		};
	}

	if (syncStatus === 'syncing') {
		return { color: 'text-warning', icon: RefreshCw, text: 'Syncing...' };
	}

	if (syncStatus === 'error') {
		return { color: 'text-destructive', icon: CircleAlert, text: 'Sync failed' };
	}

	if (params.providerNeedsAttention) {
		return {
			color: 'text-warning',
			icon: TriangleAlert,
			text: 'Backup storage needs attention'
		};
	}

	if (syncStatus === 'success') {
		return { color: 'text-success', icon: CircleCheck, text: 'Synced' };
	}

	if (pendingCount > 0) {
		return {
			color: 'text-warning',
			icon: Clock,
			text: `${pendingCount} pending`
		};
	}

	return { color: 'text-success', icon: Wifi, text: 'Up to date' };
}
