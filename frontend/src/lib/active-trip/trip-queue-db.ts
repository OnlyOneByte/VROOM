import type { LocalTrip, TripQueueStore } from './trip-queue.ts';

const DB_NAME = 'vroom_trips';
const STORE = 'checkins';

export function hasTripQueueDb(): boolean {
	return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function updateTrip(
	owner: string,
	change: (stored: LocalTrip | null) => LocalTrip | null | undefined
): Promise<LocalTrip | null> {
	const db = await openDb();
	try {
		return await new Promise((resolve, reject) => {
			const transaction = db.transaction(STORE, 'readwrite');
			const store = transaction.objectStore(STORE);
			let result: LocalTrip | null = null;
			const read = store.get(owner);
			read.onsuccess = () => {
				const stored = (read.result as LocalTrip | undefined) ?? null;
				try {
					const next = change(stored);
					result = next === undefined ? stored : next;
					if (next === null) store.delete(owner);
					else if (next) store.put(JSON.parse(JSON.stringify(next)), owner);
				} catch (error) {
					transaction.abort();
					reject(error);
				}
			};
			transaction.oncomplete = () => resolve(result);
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

export function tripQueueStore(owner: string): TripQueueStore {
	return {
		read: () => updateTrip(owner, () => undefined),
		update: change => updateTrip(owner, change)
	};
}
