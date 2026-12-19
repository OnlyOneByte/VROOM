export type OutboxKind = 'readings' | 'reminders' | 'vehicles';

export interface OutboxQueue {
	load(owner: string): Promise<unknown[]>;
	clear(owner: string): Promise<void>;
	send(): Promise<boolean>;
}

interface OutboxEntry {
	key: (owner: string) => string;
	noun: string;
	queue: () => Promise<OutboxQueue>;
}

export const OUTBOXES: Record<OutboxKind, OutboxEntry> = {
	readings: {
		key: owner => `odometer:${owner}`,
		noun: 'Odometer',
		queue: () => import('./odometer-outbox').then(module => module.outbox)
	},
	reminders: {
		key: owner => `reminders:${owner}`,
		noun: 'Reminder',
		queue: () => import('./reminder-outbox').then(module => module.outbox)
	},
	vehicles: {
		key: owner => `vehicles:${owner}`,
		noun: 'Vehicle',
		queue: () => import('./vehicle-outbox').then(module => module.outbox)
	}
};

export const OUTBOX_KINDS = Object.keys(OUTBOXES) as OutboxKind[];

export type UnsentFlags = Partial<Record<`${OutboxKind}Unsent`, boolean>>;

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
	return OUTBOX_KINDS.reduce((sum, kind) => sum + queued[kind], 0);
}
