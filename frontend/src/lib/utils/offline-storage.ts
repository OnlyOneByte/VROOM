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
	const key = localQueueKey(owner);
	const raw = localStorage.getItem(key);
	const legacy = readLocalQueue<T>(key);
	const stored = await updateOutbox<T>(owner, rows => {
		if (!legacy?.length) return null;
		const ids = new Set(rows.map(row => row.id));
		const added = legacy.filter(row => !ids.has(row.id) && ids.add(row.id));
		return [...rows, ...added].map(normalize);
	});
	if (legacy && localStorage.getItem(key) === raw) localStorage.removeItem(key);
	return stored.map(normalize);
}

export function discardUnscopedQueue<T>(): T[] {
	if (!browser) return [];
	try {
		const unscoped = localStorage.getItem(LOCAL_QUEUE_KEY);
		if (!unscoped) return [];
		localStorage.removeItem(LOCAL_QUEUE_KEY);
		return parseQueue<T>(unscoped) ?? [];
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the unscoped offline queue:', error);
		return [];
	}
}

export function scopedLocalRows(): unknown[] {
	const rows: unknown[] = [];
	for (let index = 0; index < localStorage.length; index++) {
		const key = localStorage.key(index);
		if (!key?.startsWith(`${LOCAL_QUEUE_KEY}:`)) continue;
		rows.push(...(parseQueue<unknown>(localStorage.getItem(key) ?? '') ?? []));
	}
	return rows;
}

export function localQueueBlobs(): string[] {
	const blobs: string[] = [];
	for (let index = 0; index < localStorage.length; index++) {
		const key = localStorage.key(index);
		if (key?.startsWith(LOCAL_QUEUE_KEY)) blobs.push(localStorage.getItem(key) ?? '');
	}
	return blobs;
}
