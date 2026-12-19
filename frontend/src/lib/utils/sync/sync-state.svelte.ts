import type { OfflineExpense, OfflineExpenseChange } from '#lib/utils/sync/expense-outbox.ts';
import { onSignOut } from '#lib/stores/sign-out-hooks.ts';

export interface SyncConflict {
	id: string;
	localExpense: OfflineExpense;
	change?: OfflineExpenseChange;
	owner?: string | null;
	serverExpense: {
		id: string;
		updatedAt?: string;
		date: string;
		amount: number;
		tags: string[];
		category?: string;
		description?: string;
		volume?: number;
		charge?: number;
	};
}

export interface SyncConfig {
	maxRetries: number;
	retryDelay: number;
	conflictResolution: 'ask_user' | 'keep_local' | 'keep_server';
}

let _syncConfig = $state<SyncConfig>({
	maxRetries: 3,
	retryDelay: 1000,
	conflictResolution: 'ask_user'
});

export const syncConfig = {
	get current() {
		return _syncConfig;
	},
	set current(value: SyncConfig) {
		_syncConfig = value;
	},
	update(fn: (config: SyncConfig) => SyncConfig) {
		_syncConfig = fn(_syncConfig);
	}
};

let _syncConflicts = $state<SyncConflict[]>([]);

export const syncConflicts = {
	get current() {
		return _syncConflicts;
	},
	set current(value: SyncConflict[]) {
		_syncConflicts = value;
	}
};

let _lastSyncTime = $state<Date | null>(null);
let _lastBackupTime = $state<Date | null>(null);
let _lastSheetsSync = $state<Date | null>(null);
let _lastDataChangeTime = $state<Date | null>(null);

export const lastSyncTime = {
	get current() {
		return _lastSyncTime;
	},
	set current(value: Date | null) {
		_lastSyncTime = value;
	}
};

export const lastBackupTime = {
	get current() {
		return _lastBackupTime;
	},
	set current(value: Date | null) {
		_lastBackupTime = value;
	}
};

export const lastSheetsSync = {
	get current() {
		return _lastSheetsSync;
	},
	set current(value: Date | null) {
		_lastSheetsSync = value;
	}
};

export const lastDataChangeTime = {
	get current() {
		return _lastDataChangeTime;
	},
	set current(value: Date | null) {
		_lastDataChangeTime = value;
	}
};

let _backupEnabled = $state(false);
let _sheetsSyncEnabled = $state(false);

export const backupEnabled = {
	get current() {
		return _backupEnabled;
	},
	set current(value: boolean) {
		_backupEnabled = value;
	}
};

export const sheetsSyncEnabled = {
	get current() {
		return _sheetsSyncEnabled;
	},
	set current(value: boolean) {
		_sheetsSyncEnabled = value;
	}
};

let _providerNeedsAttention = $state(false);

export const providerNeedsAttention = {
	get current() {
		return _providerNeedsAttention;
	},
	set current(value: boolean) {
		_providerNeedsAttention = value;
	}
};

let account = 0;

export function syncAccount(): number {
	return account;
}

onSignOut(() => {
	account++;
	_syncConflicts = [];
	_lastSyncTime = null;
	_lastBackupTime = null;
	_lastSheetsSync = null;
	_lastDataChangeTime = null;
	_backupEnabled = false;
	_sheetsSyncEnabled = false;
	_providerNeedsAttention = false;
});
