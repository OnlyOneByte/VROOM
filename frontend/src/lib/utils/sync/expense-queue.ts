import {
	loadOfflineChanges,
	loadOfflineExpenses,
	takeOfflineQueue
} from '#lib/utils/sync/expense-outbox.ts';
import { deletePendingPhotos } from '#lib/utils/sync/outbox-photos.ts';
import type { OutboxQueue, SyncRun } from './outboxes';

let sender: (run: SyncRun) => Promise<boolean> = async () => false;

export function sendExpensesWith(send: (run: SyncRun) => Promise<boolean>): void {
	sender = send;
}

export const outbox: OutboxQueue = {
	load: async owner => [
		...loadOfflineExpenses(owner).filter(expense => !expense.synced),
		...loadOfflineChanges(owner)
	],
	clear: async owner => {
		const photos = await takeOfflineQueue(owner);
		await Promise.allSettled(photos.map(deletePendingPhotos));
	},
	send: run => sender(run)
};
