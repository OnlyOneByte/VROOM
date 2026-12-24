import { browser } from '$app/env';
import { openStoreDb } from '#lib/utils/offline-outbox-db.ts';

const PHOTO_DB_NAME = 'vroom_offline_photos';
const PHOTO_STORE = 'photos';
const ORPHANED_PHOTOS_KEY = 'vroom_orphaned_photos';

export const MAX_QUEUED_PHOTOS = 30;
export const MAX_QUEUED_PHOTO_BYTES = 150 * 1024 * 1024;

export interface QueuedPhotoTotals {
	count: number;
	bytes: number;
}

function hasPhotoStore(): boolean {
	return browser && typeof indexedDB !== 'undefined';
}

async function runPhotoStore<T>(
	mode: 'readonly' | 'readwrite',
	operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openStoreDb(PHOTO_DB_NAME, PHOTO_STORE);
	try {
		return await new Promise<T>((resolve, reject) => {
			const transaction = db.transaction(PHOTO_STORE, mode);
			const request = operation(transaction.objectStore(PHOTO_STORE));
			transaction.oncomplete = () => resolve(request.result);
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

export async function savePendingPhotos(clientId: string, photos: File[]): Promise<boolean> {
	if (photos.length === 0) {
		if (hasPhotoStore()) void deletePendingPhotos(clientId).catch(() => undefined);
		return true;
	}
	if (!hasPhotoStore()) return false;
	try {
		await runPhotoStore('readwrite', store => store.put(photos, clientId));
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline photos:', error);
		return false;
	}
}

export async function queuedPhotoTotals(): Promise<QueuedPhotoTotals> {
	if (!hasPhotoStore()) return { count: 0, bytes: 0 };
	const entries = await runPhotoStore<unknown[]>('readonly', store => store.getAll());
	const photos = entries.flatMap(entry => (Array.isArray(entry) ? (entry as File[]) : []));
	return { count: photos.length, bytes: photos.reduce((sum, photo) => sum + photo.size, 0) };
}

export async function hasRoomForQueuedPhotos(photos: File[]): Promise<boolean> {
	if (photos.length === 0) return true;
	const queued = await queuedPhotoTotals().catch(() => ({ count: 0, bytes: 0 }));
	const adding = photos.reduce((sum, photo) => sum + photo.size, 0);
	return (
		queued.count + photos.length <= MAX_QUEUED_PHOTOS &&
		queued.bytes + adding <= MAX_QUEUED_PHOTO_BYTES
	);
}

export async function loadPendingPhotos(clientId: string): Promise<File[]> {
	if (!hasPhotoStore()) return [];
	const photos = await runPhotoStore<unknown>('readonly', store => store.get(clientId));
	return Array.isArray(photos) ? photos : [];
}

export async function deletePendingPhotos(clientId: string): Promise<void> {
	if (!hasPhotoStore()) return;
	await runPhotoStore('readwrite', store => store.delete(clientId));
}

export function orphanedPhotoKeys(): string[] {
	try {
		const listed: unknown = JSON.parse(localStorage.getItem(ORPHANED_PHOTOS_KEY) ?? '[]');
		return Array.isArray(listed)
			? listed.filter((key): key is string => typeof key === 'string')
			: [];
	} catch {
		return [];
	}
}

function listOrphanedPhotoKeys(keys: string[]): void {
	try {
		if (keys.length === 0) localStorage.removeItem(ORPHANED_PHOTOS_KEY);
		else localStorage.setItem(ORPHANED_PHOTOS_KEY, JSON.stringify(keys));
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to list orphaned offline photos:', error);
	}
}

export function forgetOrphanedPhotoKeys(keys: string[]): void {
	const forgotten = new Set(keys);
	const listed = orphanedPhotoKeys();
	if (listed.some(key => forgotten.has(key))) {
		listOrphanedPhotoKeys(listed.filter(key => !forgotten.has(key)));
	}
}

export async function discardOrphanedPhotos(key: string): Promise<void> {
	try {
		await deletePendingPhotos(key);
	} catch {
		listOrphanedPhotoKeys([...new Set([...orphanedPhotoKeys(), key])]);
	}
}
