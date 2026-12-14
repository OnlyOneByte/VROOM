import { whenIdle } from '#lib/utils/idle.ts';

const DB_NAME = 'vroom_read_cache';
const DB_VERSION = 3;
const STORE = 'reads';
const SIZES = 'sizes';
const TOTALS = 'totals';
const BY_AGE = 'savedAt';
const TOTAL_CHARS = 'chars';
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
			for (const name of [STORE, SIZES, TOTALS]) {
				if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
				const store = db.createObjectStore(name);
				if (name === SIZES) store.createIndex(BY_AGE, 'savedAt');
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

let shared: { factory: IDBFactory; db: Promise<IDBDatabase> } | null = null;

function connection(): Promise<IDBDatabase> {
	if (shared?.factory === indexedDB) return shared.db;
	const current = { factory: indexedDB, db: openDb() };
	shared = current;
	const forget = () => {
		if (shared === current) shared = null;
	};
	current.db.then(db => {
		db.onversionchange = () => {
			forget();
			db.close();
		};
		db.onclose = forget;
	}, forget);
	return current.db;
}

interface Stores {
	reads: IDBObjectStore;
	sizes: IDBObjectStore;
	totals: IDBObjectStore;
}

interface SavedSize {
	savedAt: number;
	size: number;
}

async function inStore<T>(
	mode: 'readonly' | 'readwrite',
	work: (stores: Stores, done: (value: T) => void) => void
): Promise<T> {
	const db = await connection();
	return new Promise<T>((resolve, reject) => {
		let transaction: IDBTransaction;
		try {
			transaction = db.transaction([STORE, SIZES, TOTALS], mode);
		} catch (error) {
			if (shared?.factory === indexedDB) shared = null;
			reject(error);
			return;
		}
		let result: T;
		work(
			{
				reads: transaction.objectStore(STORE),
				sizes: transaction.objectStore(SIZES),
				totals: transaction.objectStore(TOTALS)
			},
			value => (result = value)
		);
		transaction.oncomplete = () => resolve(result);
		transaction.onerror = () => reject(transaction.error);
		transaction.onabort = () => reject(transaction.error);
	});
}

function withTotal({ totals }: Stores, work: (chars: number) => void): void {
	const saved = totals.get(TOTAL_CHARS);
	saved.onsuccess = () => work((saved.result as number | undefined) ?? 0);
}

function keepWithinLimits({ reads, sizes, totals }: Stores, startChars: number): void {
	let chars = startChars;
	const counted = sizes.count();
	counted.onsuccess = () => {
		let count = counted.result;
		const fits = () => count <= MAX_CACHED_READS && chars <= MAX_CACHED_READS_TOTAL_CHARS;
		const finish = () => void totals.put(Math.max(0, chars), TOTAL_CHARS);
		if (fits()) {
			finish();
			return;
		}
		const oldest = sizes.index(BY_AGE).openCursor();
		oldest.onsuccess = () => {
			const entry = oldest.result;
			if (!entry || fits()) {
				finish();
				return;
			}
			reads.delete(entry.primaryKey);
			sizes.delete(entry.primaryKey);
			count--;
			chars -= (entry.value as SavedSize).size;
			entry.continue();
		};
	};
}

interface Write {
	owner: string;
	url: string;
	body: unknown;
	size?: number;
}

function sizeToKeep({ body, size }: Write): number | null {
	if (size !== undefined) return size;
	const measured = jsonLength(body);
	return measured !== null && measured <= MAX_CACHED_READ_CHARS ? measured : null;
}

function put({ reads, sizes }: Stores, key: string[], body: unknown, size: number): boolean {
	const savedAt = Date.now();
	try {
		reads.put({ savedAt, body }, key);
	} catch {
		return false;
	}
	sizes.put({ savedAt, size } satisfies SavedSize, key);
	return true;
}

function applyWrites(stores: Stores, writes: Write[]): void {
	withTotal(stores, startChars => {
		let chars = startChars;
		writes.forEach((write, i) => {
			const key = [write.owner, write.url];
			const previous = stores.sizes.get(key);
			previous.onsuccess = () => {
				chars -= (previous.result as SavedSize | undefined)?.size ?? 0;
				const size = sizeToKeep(write);
				if (size !== null && put(stores, key, write.body, size)) {
					chars += size;
				} else {
					stores.reads.delete(key);
					stores.sizes.delete(key);
				}
				if (i === writes.length - 1) keepWithinLimits(stores, chars);
			};
		});
	});
}

function writeAll(writes: Write[]): Promise<void> {
	return writes.length
		? inStore<void>('readwrite', stores => applyWrites(stores, writes))
		: Promise.resolve();
}

export async function saveRead(
	owner: string,
	url: string,
	body: unknown,
	stillWanted: () => boolean = () => true,
	size = jsonLength(body) ?? 0
): Promise<void> {
	await connection();
	if (stillWanted()) await writeAll([{ owner, url, body, size }]);
}

export function loadRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return inStore<CachedRead | undefined>('readonly', ({ reads }, done) => {
		const read = reads.get([owner, url]);
		read.onsuccess = () => done(read.result as CachedRead | undefined);
	});
}

const canStore = (url: string) => typeof indexedDB !== 'undefined' && isCachedRead(url);

interface Queued {
	owner: string;
	url: string;
	body: unknown;
	stillWanted: () => boolean;
}

const queued = new Map<string, Queued>();
let pending: { done: Promise<void>; settle: (error?: unknown) => void } | null = null;
let inFlight: Promise<void> = Promise.resolve();

function flush(): void {
	const batch = pending;
	pending = null;
	const writes = [...queued.values()];
	queued.clear();
	inFlight = inFlight
		.catch(() => undefined)
		.then(async () => {
			await connection();
			await writeAll(writes.filter(write => write.stillWanted()));
		});
	inFlight.then(
		() => batch?.settle(),
		error => batch?.settle(error)
	);
}

export function keepRead(
	owner: string,
	url: string,
	body: unknown,
	stillWanted: () => boolean = () => true
): Promise<void> {
	if (!canStore(url)) return Promise.resolve();
	queued.set(JSON.stringify([owner, url]), { owner, url, body, stillWanted });
	if (!pending) {
		let settle!: (error?: unknown) => void;
		const done = new Promise<void>((resolve, reject) => {
			settle = error => (error === undefined ? resolve() : reject(error));
		});
		pending = { done, settle };
		whenIdle(flush);
	}
	return pending.done;
}

export async function savedRead(owner: string, url: string): Promise<CachedRead | undefined> {
	return canStore(url) ? loadRead(owner, url) : undefined;
}

export async function clearReadCache(owner: string): Promise<void> {
	for (const [key, write] of queued) if (write.owner === owner) queued.delete(key);
	await inFlight.catch(() => undefined);
	await inStore<void>('readwrite', stores => {
		const range = IDBKeyRange.bound([owner], [owner, []]);
		withTotal(stores, startChars => {
			let chars = startChars;
			const owned = stores.sizes.openCursor(range);
			owned.onsuccess = () => {
				const entry = owned.result;
				if (entry) {
					chars -= (entry.value as SavedSize).size;
					entry.continue();
					return;
				}
				stores.reads.delete(range);
				stores.sizes.delete(range);
				stores.totals.put(Math.max(0, chars), TOTAL_CHARS);
			};
		});
	});
}
