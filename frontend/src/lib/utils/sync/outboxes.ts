import { OUTBOX_STORAGE, type OutboxKind } from './outbox-keys';
import type { SyncConflict } from './sync-state.svelte';

export {
	COUNTED_KINDS,
	noteQueued,
	OUTBOX_KINDS,
	type OutboxKind,
	queuedCount,
	queuedRows
} from './outbox-keys';

export type UnsentFlags = Partial<Record<`${OutboxKind}Unsent`, boolean>>;

export interface SyncResult extends UnsentFlags {
	success: boolean;
	synced: number;
	failed: number;
	needsAttention: number;
	conflicts: SyncConflict[];
	errors: string[];
	signedOut?: boolean;
}

export interface SyncRun {
	result: SyncResult;
	skipConflicted: boolean;
	owner: string | null;
}

export const emptyResult = (): SyncResult => ({
	success: true,
	synced: 0,
	failed: 0,
	needsAttention: 0,
	conflicts: [],
	errors: []
});

export interface OutboxQueue {
	load(owner: string): Promise<unknown[]>;
	clear(owner: string): Promise<void>;
	send(run: SyncRun): Promise<boolean>;
}

interface OutboxEntry {
	key: (owner: string) => string;
	noun: string;
	counted: boolean;
	queue: () => Promise<OutboxQueue>;
}

export const OUTBOXES: Record<OutboxKind, OutboxEntry> = {
	expenses: {
		...OUTBOX_STORAGE.expenses,
		noun: 'Expense',
		queue: () => import('./expense-queue').then(module => module.outbox)
	},
	readings: {
		...OUTBOX_STORAGE.readings,
		noun: 'Odometer',
		queue: () => import('./odometer-outbox').then(module => module.outbox)
	},
	reminders: {
		...OUTBOX_STORAGE.reminders,
		noun: 'Reminder',
		queue: () => import('./reminder-outbox').then(module => module.outbox)
	},
	vehicles: {
		...OUTBOX_STORAGE.vehicles,
		noun: 'Vehicle',
		queue: () => import('./vehicle-outbox').then(module => module.outbox)
	}
};
