import { browser } from '$app/env';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';

const LOCAL_QUEUE_KEY = 'vroom_offline_expenses';

export function localQueueKey(owner: string | null): string {
	return owner ? `${LOCAL_QUEUE_KEY}:${owner}` : LOCAL_QUEUE_KEY;
}

function parseQueue<T>(stored: string): T[] | null {
	try {
		const parsed: unknown = JSON.parse(stored);
		return Array.isArray(parsed) ? (parsed as T[]) : null;
	} catch {
		return null;
	}
}

function stashCorruptedBlob(key: string): void {
	try {
		const raw = localStorage.getItem(key);
		if (raw) localStorage.setItem(`${key}.corrupt`, raw);
	} catch {
		// Best-effort: a failed stash must not block startup.
	}
}

function readLocalQueue<T>(key: string): T[] | null {
	const stored = localStorage.getItem(key);
	if (!stored) return null;
	const rows = parseQueue<T>(stored);
	if (!rows) stashCorruptedBlob(key);
	return rows;
}

export function loadLocalQueue<T>(owner: string | null, normalize: (row: T) => T): T[] {
	if (!browser) return [];
	try {
		const stored = localStorage.getItem(localQueueKey(owner));
		if (!stored) return [];
		const entries: T[] = JSON.parse(stored);
		return entries.map(normalize);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to load offline expenses:', error);
		stashCorruptedBlob(localQueueKey(owner));
		return [];
	}
}

export function saveLocalQueue<T>(entries: T[], owner: string | null): boolean {
	try {
		localStorage.setItem(localQueueKey(owner), JSON.stringify(entries));
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline expenses:', error);
		return false;
	}
}

export function removeLocalQueue(owner: string): void {
	try {
		localStorage.removeItem(localQueueKey(owner));
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the offline queue:', error);
	}
}

export async function moveLocalQueueToOutbox<T extends { id: string }>(
	owner: string,
	normalize: (row: T) => T
): Promise<T[]> {
	const sources = [localQueueKey(owner), LOCAL_QUEUE_KEY].map(key => ({
		key,
		raw: localStorage.getItem(key),
		rows: readLocalQueue<T>(key)
	}));
	const legacy = sources.flatMap(source => source.rows ?? []);
	const stored = await updateOutbox<T>(owner, rows => {
		if (legacy.length === 0) return null;
		const ids = new Set(rows.map(row => row.id));
		const added = legacy.filter(row => !ids.has(row.id) && ids.add(row.id));
		return [...rows, ...added].map(normalize);
	});
	for (const source of sources) {
		if (source.rows && localStorage.getItem(source.key) === source.raw) {
			localStorage.removeItem(source.key);
		}
	}
	return stored.map(normalize);
}

export function adoptUnscopedQueue<T extends { id: string }>(
	owner: string | null,
	normalize: (row: T) => T
): void {
	if (!browser) return;
	try {
		const unscoped = localStorage.getItem(LOCAL_QUEUE_KEY);
		if (!unscoped) return;
		const adopted: T[] = JSON.parse(unscoped);
		const owned = loadLocalQueue(owner, normalize);
		const ownedIds = new Set(owned.map(expense => expense.id));
		const merged = [...owned, ...adopted.filter(expense => !ownedIds.has(expense.id))];
		localStorage.setItem(localQueueKey(owner), JSON.stringify(merged));
		localStorage.removeItem(LOCAL_QUEUE_KEY);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to adopt the unscoped offline queue:', error);
	}
}
