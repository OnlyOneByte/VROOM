const DB_NAME = 'vroom_read_cache';
const DB_VERSION = 2;
const STORE = 'reads';
const SIZES = 'sizes';
export const MAX_CACHED_READS = 500;
export const MAX_CACHED_READ_CHARS = 512 * 1024;
export const MAX_CACHED_READS_TOTAL_CHARS = 20 * 1024 * 1024;

const CACHED_READ_PATHS: readonly RegExp[] = [
	/^\/vehicles$/,
	/^\/vehicles\/[A-Za-z0-9_-]+(\/stats)?$/,
	/^\/insurance\/vehicles\/[A-Za-z0-9_-]+\/policies$/,
	/^\/financing\/vehicles\/[A-Za-z0-9_-]+\/financing$/,
	/^\/financing\/[A-Za-z0-9_-]+\/payments$/,
	/^\/odometer\/[A-Za-z0-9_-]+(\/history)?$/,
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

function jsonLength(body: unknown): number | null {
	try {
		return JSON.stringify(body)?.length ?? 0;
	} catch {
		return null;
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
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			const db = request.result;
			for (const name of [STORE, SIZES]) {
				if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
				db.createObjectStore(name);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

interface Stores {
	reads: IDBObjectStore;
	sizes: IDBObjectStore;
}

interface SavedSize {
	savedAt: number;
	size: number;
}

async function inStore<T>(
	mode: 'readonly' | 'readwrite',
	work: (stores: Stores, done: (value: T) => void) => void,
	stillWanted: () => boolean = () => true
): Promise<T | undefined> {
	const db = await openDb();
	try {
		if (!stillWanted()) return undefined;
		return await new Promise<T>((resolve, reject) => {
			const transaction = db.transaction([STORE, SIZES], mode);
			let result: T;
			work(
				{ reads: transaction.objectStore(STORE), sizes: transaction.objectStore(SIZES) },
				value => (result = value)
			);
			transaction.oncomplete = () => resolve(result);
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

function keepWithinLimits({ reads, sizes }: Stores): void {
	const all = sizes.getAll();
	const keys = sizes.getAllKeys();
	keys.onsuccess = () => {
		const entries = (all.result as SavedSize[])
			.map((saved, i) => ({ ...saved, key: keys.result[i]! }))
			.sort((a, b) => a.savedAt - b.savedAt);
		let count = entries.length;
		let total = entries.reduce((sum, entry) => sum + entry.size, 0);
		for (const entry of entries) {
			if (count <= MAX_CACHED_READS && total <= MAX_CACHED_READS_TOTAL_CHARS) break;
			reads.delete(entry.key);
			sizes.delete(entry.key);
			count--;
			total -= entry.size;
		}
	};
}

export async function saveRead(
	owner: string,
	url: string,
	body: unknown,
	stillWanted?: () => boolean,
	size = jsonLength(body) ?? 0
): Promise<void> {
	await inStore<void>(
		'readwrite',
		stores => {
			const savedAt = Date.now();
			stores.reads.put({ savedAt, body }, [owner, url]);
			stores.sizes.put({ savedAt, size } satisfies SavedSize, [owner, url]);
			keepWithinLimits(stores);
		},
		stillWanted
	);
}

function forgetRead(owner: string, url: string): Promise<void | undefined> {
	return inStore<void>('readwrite', ({ reads, sizes }) => {
		reads.delete([owner, url]);
		sizes.delete([owner, url]);
	});
}

export function loadRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return inStore<CachedRead | undefined>('readonly', ({ reads }, done) => {
		const read = reads.get([owner, url]);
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
	if (!canStore(url)) return;
	const size = jsonLength(body);
	if (size !== null && size <= MAX_CACHED_READ_CHARS) {
		await saveRead(owner, url, body, stillWanted, size);
	} else {
		await forgetRead(owner, url);
	}
}

export async function savedRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return canStore(url) ? loadRead(owner, url) : undefined;
}

export async function clearReadCache(owner: string): Promise<void> {
	await inStore<void>('readwrite', ({ reads, sizes }) => {
		const range = IDBKeyRange.bound([owner], [owner, []]);
		reads.delete(range);
		sizes.delete(range);
	});
}
