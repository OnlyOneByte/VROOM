import { clearOfflineCaches, clearOfflineQueue } from '#lib/utils/offline-storage.ts';

export const PAGE_CACHE = 'vroom-pages';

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
