export type OutboxKind = 'expenses' | 'readings' | 'reminders' | 'vehicles';

interface OutboxStorage {
	key: (owner: string) => string;
	counted: boolean;
}

export const OUTBOX_STORAGE: Record<OutboxKind, OutboxStorage> = {
	expenses: { key: owner => owner, counted: false },
	readings: { key: owner => `odometer:${owner}`, counted: true },
	reminders: { key: owner => `reminders:${owner}`, counted: true },
	vehicles: { key: owner => `vehicles:${owner}`, counted: true }
};

export const OUTBOX_KINDS = Object.keys(OUTBOX_STORAGE) as OutboxKind[];

export const COUNTED_KINDS = OUTBOX_KINDS.filter(kind => OUTBOX_STORAGE[kind].counted);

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
