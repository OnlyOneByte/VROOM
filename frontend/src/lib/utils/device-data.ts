import {
	clearOfflineCaches,
	deletePendingPhotos,
	loadOfflineChanges,
	loadOfflineExpenses,
	takeOfflineQueue
} from '#lib/utils/offline-storage.ts';

export const PAGE_CACHE = 'vroom-pages';

export function countUnsyncedItems(): number {
	return loadOfflineExpenses().filter(expense => !expense.synced).length + loadOfflineChanges().length;
}

export async function clearOfflineQueue(owner: string): Promise<void> {
	const photos = await takeOfflineQueue(owner);
	await Promise.allSettled(photos.map(deletePendingPhotos));
}

export async function removeDeviceData(
	owner: string,
	{ keepUnsynced }: { keepUnsynced: boolean }
): Promise<void> {
	clearOfflineCaches(owner);
	await Promise.allSettled([
		import('#lib/utils/read-cache.ts').then(cache => cache.clearReadCache(owner)),
		globalThis.caches?.delete(PAGE_CACHE),
		keepUnsynced ? undefined : clearOfflineQueue(owner)
	]);
}
