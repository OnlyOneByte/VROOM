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
	counted: boolean;
}

export const OUTBOXES: Record<OutboxKind, OutboxEntry> = {
	expenses: { key: owner => owner, counted: false },
	readings: { key: owner => `odometer:${owner}`, counted: true },
	reminders: { key: owner => `reminders:${owner}`, counted: true },
	vehicles: { key: owner => `vehicles:${owner}`, counted: true }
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
