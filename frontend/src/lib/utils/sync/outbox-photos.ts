import { browser } from '$app/env';
import { openStoreDb } from '#lib/utils/offline-outbox-db.ts';

const PHOTO_DB_NAME = 'vroom_offline_photos';
const PHOTO_STORE = 'photos';

export const MAX_QUEUED_PHOTOS = 30;
export const MAX_QUEUED_PHOTO_BYTES = 150 * 1024 * 1024;

export interface QueuedPhotoTotals {
	count: number;
	bytes: number;
}

export function hasPhotoStore(): boolean {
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

const PHOTO_EDIT_PREFIX = 'edit:';

export interface PhotoEdit {
	editId: string;
	owner: string;
	entryId: string;
	clientId: string;
	replaces?: string;
	before?: File[];
}

export interface PhotoEditSettlement {
	put?: { clientId: string; photos: File[] };
	remove: string[];
}

function isPhotoEdit(value: unknown): value is PhotoEdit {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const edit = value as Partial<PhotoEdit>;
	return (
		typeof edit.editId === 'string' &&
		typeof edit.owner === 'string' &&
		typeof edit.entryId === 'string' &&
		typeof edit.clientId === 'string'
	);
}

export async function beginPhotoEdit(edit: PhotoEdit, photos: File[]): Promise<boolean> {
	if (!hasPhotoStore()) return false;
	try {
		await runPhotoStore('readwrite', store => {
			if (photos.length > 0) store.put(photos, edit.clientId);
			else store.delete(edit.clientId);
			return store.put(edit, PHOTO_EDIT_PREFIX + edit.editId);
		});
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline photos:', error);
		return false;
	}
}

export async function settlePhotoEdit(
	edit: PhotoEdit,
	settlement: PhotoEditSettlement
): Promise<boolean> {
	try {
		await runPhotoStore('readwrite', store => {
			const { put } = settlement;
			if (put && put.photos.length > 0) store.put(put.photos, put.clientId);
			else if (put) store.delete(put.clientId);
			for (const clientId of settlement.remove) store.delete(clientId);
			return store.delete(PHOTO_EDIT_PREFIX + edit.editId);
		});
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to settle an offline photo edit:', error);
		return false;
	}
}

export async function unsettledPhotoEdits(owner: string): Promise<PhotoEdit[]> {
	if (!hasPhotoStore()) return [];
	const entries = await runPhotoStore<unknown[]>('readonly', store => store.getAll());
	return entries.filter(isPhotoEdit).filter(edit => edit.owner === owner);
}
