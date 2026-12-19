const OUTBOX_DB_NAME = 'vroom_offline';
const OUTBOX_STORE = 'outbox';

export function hasOutboxDb(): boolean {
	return typeof indexedDB !== 'undefined';
}

export function openStoreDb(name: string, store: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(name, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(store);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

export async function updateOutbox<T>(
	key: string,
	change: (stored: T[]) => T[] | null
): Promise<T[]> {
	const db = await openStoreDb(OUTBOX_DB_NAME, OUTBOX_STORE);
	try {
		return await new Promise((resolve, reject) => {
			const transaction = db.transaction(OUTBOX_STORE, 'readwrite');
			const store = transaction.objectStore(OUTBOX_STORE);
			let result: T[] = [];
			const read = store.get(key);
			read.onsuccess = () => {
				const stored = Array.isArray(read.result) ? (read.result as T[]) : [];
				try {
					const next = change(stored);
					result = next ?? stored;
					if (next) store.put(JSON.parse(JSON.stringify(next)), key);
				} catch (error) {
					transaction.abort();
					reject(error);
				}
			};
			transaction.oncomplete = () => resolve(result);
			transaction.onerror = transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

export async function allOutboxRows(): Promise<unknown[]> {
	const db = await openStoreDb(OUTBOX_DB_NAME, OUTBOX_STORE);
	try {
		return await new Promise((resolve, reject) => {
			const read = db.transaction(OUTBOX_STORE, 'readonly').objectStore(OUTBOX_STORE).getAll();
			read.onsuccess = () =>
				resolve(read.result.flatMap((rows: unknown) => (Array.isArray(rows) ? rows : [])));
			read.onerror = () => reject(read.error);
		});
	} finally {
		db.close();
	}
}
