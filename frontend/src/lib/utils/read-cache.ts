const DB_NAME = 'vroom_read_cache';
const STORE = 'reads';
const SAVED_AT_INDEX = 'savedAt';
export const MAX_CACHED_READS = 500;
export const MAX_CACHED_READ_CHARS = 512 * 1024;

const CACHED_READ_PATHS: readonly RegExp[] = [
	/^\/vehicles$/,
	/^\/expenses$/,
	/^\/expenses\/(count|summary|monthly-totals)$/,
	/^\/reminders$/,
	/^\/reminders\/(recurring-cost|notifications)$/,
	/^\/insurance$/,
	/^\/trips$/,
	/^\/trips\/summary$/,
	/^\/shares\/(received|notifications)$/,
	/^\/analytics\/query(\/items)?$/,
	/^\/analytics\/(summary|quick-stats|fuel-efficiency|fuel-stats|fuel-advanced|cross-vehicle|financing|insurance|vehicle-health|vehicle-tco|vehicle-expenses|insights)$/,
	/^\/settings$/
];

function fitsInCache(body: unknown): boolean {
	try {
		return (JSON.stringify(body)?.length ?? 0) <= MAX_CACHED_READ_CHARS;
	} catch {
		return false;
	}
}

export interface CachedRead {
	savedAt: number;
	body: unknown;
}

export function isCachedRead(url: string): boolean {
	const path = url.split('?', 1)[0] ?? '';
	return CACHED_READ_PATHS.some(pattern => pattern.test(path));
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore(STORE).createIndex(SAVED_AT_INDEX, SAVED_AT_INDEX);
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function inStore<T>(
	mode: 'readonly' | 'readwrite',
	work: (store: IDBObjectStore, done: (value: T) => void) => void,
	stillWanted: () => boolean = () => true
): Promise<T | undefined> {
	const db = await openDb();
	try {
		if (!stillWanted()) return undefined;
		return await new Promise<T>((resolve, reject) => {
			const transaction = db.transaction(STORE, mode);
			let result: T;
			work(transaction.objectStore(STORE), value => (result = value));
			transaction.oncomplete = () => resolve(result);
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

function dropOldest(store: IDBObjectStore, excess: number): void {
	let left = excess;
	const cursor = store.index(SAVED_AT_INDEX).openKeyCursor();
	cursor.onsuccess = () => {
		const position = cursor.result;
		if (!position || left <= 0) return;
		store.delete(position.primaryKey);
		left--;
		position.continue();
	};
}

export async function saveRead(
	owner: string,
	url: string,
	body: unknown,
	stillWanted?: () => boolean
): Promise<void> {
	await inStore<void>(
		'readwrite',
		store => {
			store.put({ savedAt: Date.now(), body }, [owner, url]);
			const count = store.count();
			count.onsuccess = () => {
				if (count.result > MAX_CACHED_READS) dropOldest(store, count.result - MAX_CACHED_READS);
			};
		},
		stillWanted
	);
}

export function loadRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return inStore<CachedRead | undefined>('readonly', (store, done) => {
		const read = store.get([owner, url]);
		read.onsuccess = () => done(read.result as CachedRead | undefined);
	});
}

const canStore = (url: string) => typeof indexedDB !== 'undefined' && isCachedRead(url);

export async function keepRead(
	owner: string,
	url: string,
	body: unknown,
	stillWanted?: () => boolean
): Promise<void> {
	if (canStore(url) && fitsInCache(body)) await saveRead(owner, url, body, stillWanted);
}

export async function savedRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return canStore(url) ? loadRead(owner, url) : undefined;
}

export async function clearReadCache(owner: string): Promise<void> {
	await inStore<void>('readwrite', store => {
		store.delete(IDBKeyRange.bound([owner], [owner, []]));
	});
}
