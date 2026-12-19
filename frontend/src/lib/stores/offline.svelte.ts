import { browser } from '$app/env';
import type { OfflineExpense, OfflineExpenseChange } from '#lib/utils/sync/expense-outbox.ts';
import { onSignOut } from '#lib/stores/sign-out-hooks.ts';

let _isOnline = $state(browser ? navigator.onLine : true);

export const onlineStatus = {
	get current() {
		return _isOnline;
	},
	set current(value: boolean) {
		_isOnline = value;
	}
};

if (browser) {
	window.addEventListener('online', () => {
		_isOnline = true;
	});
	window.addEventListener('offline', () => {
		_isOnline = false;
	});
}

let _cachedReadsSince = $state<number | null>(null);
let _cachedReadViewers = 0;

export const cachedReads = {
	get since() {
		return _cachedReadsSince;
	},
	get shown() {
		return _cachedReadViewers > 0;
	},
	show(): () => void {
		_cachedReadViewers += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			_cachedReadViewers -= 1;
		};
	},
	note(savedAt: number) {
		_cachedReadsSince = Math.min(_cachedReadsSince ?? savedAt, savedAt);
	},
	reset() {
		_cachedReadsSince = null;
	}
};

onSignOut(() => {
	cachedReads.reset();
	_syncStatus = 'idle';
});

let _offlineExpenses = $state<OfflineExpense[]>([]);

export const offlineExpenseQueue = {
	get current() {
		return _offlineExpenses;
	},
	set current(value: OfflineExpense[]) {
		_offlineExpenses = value;
	}
};

let _offlineChanges = $state<OfflineExpenseChange[]>([]);

export const offlineChangeQueue = {
	get current() {
		return _offlineChanges;
	},
	set current(value: OfflineExpenseChange[]) {
		_offlineChanges = value;
	}
};

let _syncStatus = $state<'idle' | 'syncing' | 'error' | 'success'>('idle');

export const syncState = {
	get current() {
		return _syncStatus;
	},
	set current(value: 'idle' | 'syncing' | 'error' | 'success') {
		_syncStatus = value;
	}
};
