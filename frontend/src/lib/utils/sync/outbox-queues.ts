import type { OutboxKind, OutboxQueue } from './outboxes';

const QUEUES: Record<OutboxKind, () => Promise<OutboxQueue>> = {
	expenses: () => import('./expense-queue').then(module => module.outbox),
	readings: () => import('./odometer-outbox').then(module => module.outbox),
	reminders: () => import('./reminder-outbox').then(module => module.outbox),
	vehicles: () => import('./vehicle-outbox').then(module => module.outbox)
};

export function outboxQueue(kind: OutboxKind): Promise<OutboxQueue> {
	return QUEUES[kind]();
}
