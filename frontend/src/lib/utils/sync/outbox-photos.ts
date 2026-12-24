import { browser } from '$app/env';
import { allOutboxRows, openStoreDb } from '#lib/utils/offline-outbox-db.ts';
import { localQueueBlobs } from '#lib/utils/offline-storage.ts';

const PHOTO_DB_NAME = 'vroom_offline_photos';
const PHOTO_STORE = 'photos';
const PHOTO_WRITE_LOCK = 'vroom-offline-photos';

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

export function withPhotoWrites<T>(run: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	return locks ? locks.request(PHOTO_WRITE_LOCK, { mode: 'shared' }, run) : run();
}

async function queuedText(): Promise<string> {
	return [...localQueueBlobs(), JSON.stringify(await allOutboxRows())].join('\n');
}

async function deleteKeysWhere(unused: (key: unknown) => boolean): Promise<void> {
	const db = await openStoreDb(PHOTO_DB_NAME, PHOTO_STORE);
	try {
		await new Promise<void>((resolve, reject) => {
			const transaction = db.transaction(PHOTO_STORE, 'readwrite');
			const store = transaction.objectStore(PHOTO_STORE);
			const keys = store.getAllKeys();
			keys.onsuccess = () => {
				for (const key of keys.result) if (unused(key)) store.delete(key);
			};
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

export async function sweepUnqueuedPhotos(): Promise<void> {
	const locks = globalThis.navigator?.locks;
	if (!locks || !hasPhotoStore()) return;
	try {
		await locks.request(PHOTO_WRITE_LOCK, { mode: 'exclusive' }, async () => {
			const queued = await queuedText();
			await deleteKeysWhere(key => !queued.includes(JSON.stringify(key)));
		});
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear unqueued offline photos:', error);
	}
}
