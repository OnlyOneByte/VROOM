import type { SyncConflict } from './sync-state.svelte';

export type OutboxKind = 'expenses' | 'readings' | 'reminders' | 'vehicles';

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
		key: owner => owner,
		noun: 'Expense',
		counted: false,
		queue: () => import('./expense-queue').then(module => module.outbox)
	},
	readings: {
		key: owner => `odometer:${owner}`,
		noun: 'Odometer',
		counted: true,
		queue: () => import('./odometer-outbox').then(module => module.outbox)
	},
	reminders: {
		key: owner => `reminders:${owner}`,
		noun: 'Reminder',
		counted: true,
		queue: () => import('./reminder-outbox').then(module => module.outbox)
	},
	vehicles: {
		key: owner => `vehicles:${owner}`,
		noun: 'Vehicle',
		counted: true,
		queue: () => import('./vehicle-outbox').then(module => module.outbox)
	}
};

export const OUTBOX_KINDS = Object.keys(OUTBOXES) as OutboxKind[];

export const COUNTED_KINDS = OUTBOX_KINDS.filter(kind => OUTBOXES[kind].counted);

const queued = Object.fromEntries(OUTBOX_KINDS.map(kind => [kind, 0])) as Record<
	OutboxKind,
	number
>;

export function noteQueued(kind: OutboxKind, count: number): void {
	queued[kind] = count;
}

export function queuedCount(kind: OutboxKind): number {
	return queued[kind];
}

export function queuedRows(): number {
	return COUNTED_KINDS.reduce((sum, kind) => sum + queued[kind], 0);
}
