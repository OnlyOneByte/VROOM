import { offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { toBackendExpense } from '#lib/services/api-transformer.ts';
import { browser } from '$app/env';
import { fromMinor, toMinor } from '#lib/utils/formatters.ts';
import type { ChargerType, Expense, ExpenseCategory, Vehicle } from '#lib/types/index.ts';
import { hasOutboxDb, updateOutbox } from '#lib/utils/offline-outbox-db.ts';

const OFFLINE_STORAGE_KEY = 'vroom_offline_expenses';
const VEHICLE_CACHE_KEY = 'vroom_offline_vehicles';
const VEHICLE_HISTORY_CACHE_KEY = 'vroom_offline_vehicle_history';
const OFFLINE_STORAGE_VERSION = '3.0';
const PHOTO_DB_NAME = 'vroom_offline_photos';
const PHOTO_STORE = 'photos';

export interface OfflineExpense {
	id: string;
	clientId?: string;
	vehicleId: string;
	type?: string;
	tags: string[];
	category: string;
	amount: number;
	currency?: string;
	date: string;
	mileage?: number;
	volume?: number;
	charge?: number;
	// Must be kept: the sync transform routes charge vs volume solely on this.
	fuelType?: string;
	chargerType?: ChargerType | null;
	// Must be kept: a missed fill-up is excluded from MPG pairing.
	missedFillup?: boolean;
	description?: string;
	location?: string;
	sourceType?: string;
	sourceId?: string;
	timestamp: number;
	synced: boolean;
	needsAttention?: boolean;
	attentionReason?: string;
	lastError?: string;
	serverId?: string;
	version?: string;
	op?: QueuedChange;
	baseUpdatedAt?: string;
}

export type QueuedChange = 'update' | 'delete';

export type QueuedExpenseValues = Omit<
	OfflineExpense,
	'id' | 'clientId' | 'timestamp' | 'synced' | 'version' | 'op' | 'baseUpdatedAt' | 'serverId'
>;

export function offlineExpenseToBackend(
	expense: OfflineExpense,
	options: { clearEmptyFields?: boolean } = {}
): ReturnType<typeof toBackendExpense> {
	return toBackendExpense(
		{
			vehicleId: expense.vehicleId,
			tags: expense.tags,
			category: expense.category as ExpenseCategory,
			amount: expense.amount,
			date: expense.date,
			mileage: expense.mileage,
			volume: expense.volume,
			charge: expense.charge,
			fuelType: expense.fuelType,
			chargerType: expense.chargerType,
			missedFillup: options.clearEmptyFields
				? (expense.missedFillup ?? false)
				: expense.missedFillup,
			description: expense.description,
			location: expense.location,
			sourceType: expense.sourceType,
			sourceId: expense.sourceId
		},
		{ isEdit: options.clearEmptyFields ?? false }
	);
}

export function isIncompleteFuelExpense(expense: OfflineExpense): boolean {
	return expense.category === 'fuel' && ((!expense.volume && !expense.charge) || !expense.mileage);
}

function roundToMinorUnit(amount: number, currency?: string): number {
	return fromMinor(toMinor(amount, currency), currency);
}

export const INCOMPLETE_FUEL_REASON =
	'Fuel expenses require volume/charge and mileage data. Please edit the expense and add the missing information.';

let queueOwner: string | null = null;
let outboxOwner: string | null = null;
let outboxBroken = false;
let queueReady: Promise<void> = Promise.resolve();
let outboxWrites: Promise<unknown> = Promise.resolve();
const loadListeners = new Set<() => void>();

function queueStorageKey(owner: string | null = queueOwner): string {
	return owner ? `${OFFLINE_STORAGE_KEY}:${owner}` : OFFLINE_STORAGE_KEY;
}

export function setOfflineQueueOwner(userId: string | null): void {
	if (userId === queueOwner) return;
	queueOwner = userId;
	outboxOwner = null;
	if (userId && browser && hasOutboxDb()) {
		outboxBroken = false;
		offlineExpenseQueue.current = [];
		queueReady = loadOutbox(userId);
		return;
	}
	queueReady = Promise.resolve();
	if (userId) adoptUnscopedQueue();
	offlineExpenseQueue.current = loadOfflineExpenses();
	if (userId) notifyQueueLoaded();
}

export function offlineQueueReady(): Promise<void> {
	return queueReady;
}

export async function refreshOfflineQueue(): Promise<void> {
	await queueReady;
	await outboxWrites;
	const owner = outboxOwner;
	if (!owner) return;
	try {
		const stored = await updateOutbox(owner, () => null);
		if (owner === outboxOwner) offlineExpenseQueue.current = stored.map(normalizeQueued);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to read the offline outbox:', error);
	}
}

const outboxChannel =
	browser && typeof BroadcastChannel !== 'undefined'
		? new BroadcastChannel('vroom_offline_outbox')
		: null;

if (outboxChannel) {
	outboxChannel.onmessage = event => {
		if (event.data === outboxOwner) void refreshOfflineQueue();
	};
}

export function onOfflineQueueLoaded(listener: () => void): () => void {
	loadListeners.add(listener);
	return () => loadListeners.delete(listener);
}

function notifyQueueLoaded(): void {
	for (const listener of loadListeners) listener();
}

async function loadOutbox(owner: string): Promise<void> {
	let loaded: OfflineExpense[] | null = null;
	try {
		loaded = await moveLocalQueueToOutbox(owner);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to open the offline outbox:', error);
	}
	if (queueOwner !== owner) return;
	outboxBroken = !loaded;
	if (loaded) {
		outboxOwner = owner;
		offlineExpenseQueue.current = loaded;
	} else {
		adoptUnscopedQueue();
		offlineExpenseQueue.current = loadOfflineExpenses();
	}
	notifyQueueLoaded();
}

function parseQueue(stored: string): OfflineExpense[] | null {
	try {
		const parsed: unknown = JSON.parse(stored);
		return Array.isArray(parsed) ? (parsed as OfflineExpense[]) : null;
	} catch {
		return null;
	}
}

function readLocalQueue(key: string): OfflineExpense[] | null {
	const stored = localStorage.getItem(key);
	if (!stored) return null;
	const rows = parseQueue(stored);
	if (!rows) stashCorruptedBlob(key);
	return rows;
}

async function moveLocalQueueToOutbox(owner: string): Promise<OfflineExpense[]> {
	const sources = [queueStorageKey(owner), OFFLINE_STORAGE_KEY].map(key => ({
		key,
		raw: localStorage.getItem(key),
		rows: readLocalQueue(key)
	}));
	const legacy = sources.flatMap(source => source.rows ?? []);
	const stored = await updateOutbox(owner, rows => {
		if (legacy.length === 0) return null;
		const ids = new Set(rows.map(row => row.id));
		const added = legacy.filter(row => !ids.has(row.id) && ids.add(row.id));
		return [...rows, ...added].map(normalizeQueued);
	});
	for (const source of sources) {
		if (source.rows && localStorage.getItem(source.key) === source.raw) {
			localStorage.removeItem(source.key);
		}
	}
	return stored.map(normalizeQueued);
}

function adoptUnscopedQueue(): void {
	if (!browser) return;
	try {
		const unscoped = localStorage.getItem(OFFLINE_STORAGE_KEY);
		if (!unscoped) return;
		const adopted: OfflineExpense[] = JSON.parse(unscoped);
		const owned = loadOfflineExpenses();
		const ownedIds = new Set(owned.map(expense => expense.id));
		const merged = [...owned, ...adopted.filter(expense => !ownedIds.has(expense.id))];
		localStorage.setItem(queueStorageKey(), JSON.stringify(merged));
		localStorage.removeItem(OFFLINE_STORAGE_KEY);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to adopt the unscoped offline queue:', error);
	}
}

export function currentOfflineQueueOwner(): string | null {
	return queueOwner;
}

function writeOwnerCache(prefix: string, value: unknown, owner: string | null = queueOwner): void {
	if (!browser || !queueOwner || owner !== queueOwner) return;
	try {
		localStorage.setItem(`${prefix}:${queueOwner}`, JSON.stringify(value));
	} catch (error) {
		if (import.meta.env.DEV) console.error(`Failed to write ${prefix}:`, error);
	}
}

function readOwnerCache<T>(prefix: string): T[] | null {
	if (!browser || !queueOwner) return null;
	try {
		const stored = localStorage.getItem(`${prefix}:${queueOwner}`);
		return stored ? (JSON.parse(stored) as T[]) : null;
	} catch (error) {
		if (import.meta.env.DEV) console.error(`Failed to read ${prefix}:`, error);
		return null;
	}
}

export function cacheVehicles(vehicles: Vehicle[], requestedFor: string | null): void {
	writeOwnerCache(VEHICLE_CACHE_KEY, vehicles, requestedFor);
}

export function loadCachedVehicles(): Vehicle[] {
	return readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY) ?? [];
}

export function updateCachedVehicle(vehicle: Vehicle, requestedFor: string | null): void {
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY);
	if (!cached?.some(v => v.id === vehicle.id)) return;
	writeOwnerCache(
		VEHICLE_CACHE_KEY,
		cached.map(v => (v.id === vehicle.id ? { ...v, ...vehicle } : v)),
		requestedFor
	);
}

export function removeCachedVehicle(vehicleId: string, requestedFor: string | null): void {
	if (requestedFor !== queueOwner) return;
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY);
	if (cached)
		writeOwnerCache(
			VEHICLE_CACHE_KEY,
			cached.filter(v => v.id !== vehicleId)
		);
	if (!browser || !queueOwner) return;
	try {
		localStorage.removeItem(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}:${queueOwner}`);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the vehicle history cache:', error);
	}
}

export function cacheVehicleHistory(
	vehicleId: string,
	expenses: Expense[],
	requestedFor: string | null
): void {
	writeOwnerCache(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}`, expenses, requestedFor);
}

export function loadCachedVehicleHistory(vehicleId: string): Expense[] | null {
	return readOwnerCache<Expense>(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}`);
}

export function clearOfflineCaches(owner: string | null = queueOwner): void {
	if (!browser || !owner) return;
	try {
		const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
		for (const key of keys) {
			if (!key?.endsWith(`:${owner}`)) continue;
			if (
				key.startsWith(`${VEHICLE_CACHE_KEY}:`) ||
				key.startsWith(`${VEHICLE_HISTORY_CACHE_KEY}:`)
			) {
				localStorage.removeItem(key);
			}
		}
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the offline caches:', error);
	}
}

function normalizeQueued(expense: OfflineExpense): OfflineExpense {
	const amount = roundToMinorUnit(expense.amount, expense.currency);
	if (!expense.version || expense.version !== OFFLINE_STORAGE_VERSION) {
		return {
			...expense,
			amount,
			clientId: expense.clientId ?? expense.id,
			version: OFFLINE_STORAGE_VERSION
		};
	}
	return amount === expense.amount ? expense : { ...expense, amount };
}

export function loadOfflineExpenses(owner: string | null = queueOwner): OfflineExpense[] {
	if (!browser) return [];
	if (owner !== null && owner === outboxOwner) return offlineExpenseQueue.current;

	try {
		const stored = localStorage.getItem(queueStorageKey(owner));
		if (!stored) return [];

		const expenses: OfflineExpense[] = JSON.parse(stored);

		return expenses.map(normalizeQueued);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to load offline expenses:', error);
		stashCorruptedBlob(queueStorageKey(owner));
		return [];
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

function saveLocalQueue(expenses: OfflineExpense[], owner: string | null): boolean {
	try {
		localStorage.setItem(queueStorageKey(owner), JSON.stringify(expenses));
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline expenses:', error);
		return false;
	}

	if (owner === queueOwner) offlineExpenseQueue.current = expenses;
	return true;
}

function changeLocalQueue(
	change: (expenses: OfflineExpense[]) => OfflineExpense[] | null,
	owner: string | null
): boolean {
	const next = change(loadOfflineExpenses(owner));
	return next === null || saveLocalQueue(next, owner);
}

async function changeOutbox(
	change: (expenses: OfflineExpense[]) => OfflineExpense[] | null,
	owner: string
): Promise<boolean> {
	if (owner === queueOwner) await queueReady;
	if (owner === queueOwner && outboxOwner !== owner) return changeLocalQueue(change, owner);
	try {
		const stored = await updateOutbox(owner, rows => change(rows.map(normalizeQueued)));
		if (owner === outboxOwner) offlineExpenseQueue.current = stored.map(normalizeQueued);
		outboxChannel?.postMessage(owner);
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline expenses:', error);
		return false;
	}
}

function changeQueue(
	change: (expenses: OfflineExpense[]) => OfflineExpense[] | null,
	owner: string | null = queueOwner
): Promise<boolean> {
	if (!browser) return Promise.resolve(false);
	if (owner === null || !hasOutboxDb() || outboxBroken) {
		return Promise.resolve(changeLocalQueue(change, owner));
	}
	const write = outboxWrites.then(() => changeOutbox(change, owner));
	outboxWrites = write.catch(() => undefined);
	return write;
}

export function saveOfflineExpenses(
	expenses: OfflineExpense[],
	owner: string | null = queueOwner
): Promise<boolean> {
	return changeQueue(() => expenses, owner);
}

export async function addOfflineExpense(
	expense: Omit<OfflineExpense, 'id' | 'clientId' | 'timestamp' | 'synced' | 'version'>,
	photos: File[] = [],
	clientId: string = crypto.randomUUID(),
	owner: string | null = queueOwner
): Promise<boolean> {
	const offlineExpense: OfflineExpense = {
		...expense,
		amount: roundToMinorUnit(expense.amount, expense.currency),
		id: `offline_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
		clientId,
		timestamp: Date.now(),
		synced: false,
		version: OFFLINE_STORAGE_VERSION
	};

	if (!(await savePendingPhotos(clientId, photos))) return false;

	const queued = await changeQueue(expenses => [...expenses, offlineExpense], owner);
	if (!queued && photos.length > 0) await deletePendingPhotos(clientId).catch(() => undefined);
	return queued;
}

export function queueExpenseChange(
	op: QueuedChange,
	target: { serverId: string; updatedAt: string },
	values: QueuedExpenseValues,
	owner: string | null = queueOwner
): Promise<boolean> {
	return changeQueue(expenses => {
		const earlier = expenses.find(
			entry => entry.op && !entry.synced && entry.serverId === target.serverId
		);
		const entry: OfflineExpense = {
			...values,
			amount: roundToMinorUnit(values.amount, values.currency),
			id: earlier?.id ?? `offline_${op}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
			op,
			serverId: target.serverId,
			baseUpdatedAt: earlier?.baseUpdatedAt ?? target.updatedAt,
			timestamp: earlier?.timestamp ?? Date.now(),
			synced: false,
			version: OFFLINE_STORAGE_VERSION
		};
		if (!earlier) return [...expenses, entry];
		return expenses.map(existing => (existing === earlier ? entry : existing));
	}, owner);
}

function isEditableParked(expense: OfflineExpense): boolean {
	return !expense.synced && !!expense.needsAttention && !expense.serverId;
}

export function findParkedExpense(id: string): OfflineExpense | undefined {
	return loadOfflineExpenses().find(expense => expense.id === id && isEditableParked(expense));
}

export type ReplaceParkedResult = 'saved' | 'not-parked' | 'photos-unreadable' | 'failed';

function sameVehicleAndDay(a: Pick<OfflineExpense, 'vehicleId' | 'date'>, b: typeof a): boolean {
	return a.vehicleId === b.vehicleId && a.date.slice(0, 10) === b.date.slice(0, 10);
}

export async function replaceParkedExpense(
	id: string,
	expense: Omit<OfflineExpense, 'id' | 'clientId' | 'timestamp' | 'synced' | 'version'>,
	photos: File[] | null
): Promise<ReplaceParkedResult> {
	const parked = findParkedExpense(id);
	if (!parked) return 'not-parked';
	if (!parked.clientId && photos?.length) return 'failed';
	const clientId =
		parked.clientId && !sameVehicleAndDay(parked, expense) ? crypto.randomUUID() : parked.clientId;
	const keepsStoredPhotos = photos === null && clientId === parked.clientId;
	const photosToSave =
		photos ??
		(keepsStoredPhotos ? null : await loadPendingPhotos(parked.clientId!).catch(() => null));
	if (!keepsStoredPhotos && photosToSave === null) return 'photos-unreadable';
	const previousPhotos =
		!keepsStoredPhotos && clientId === parked.clientId && clientId
			? await loadPendingPhotos(clientId).catch(() => null)
			: [];
	if (clientId && photosToSave && !(await savePendingPhotos(clientId, photosToSave))) {
		return 'failed';
	}
	const undoPhotos = async () => {
		if (clientId && photosToSave && previousPhotos) {
			await savePendingPhotos(clientId, previousPhotos);
		}
	};

	let stillParked = false;
	const saved = await changeQueue(expenses => {
		const existing = expenses.find(entry => entry.id === id);
		stillParked = !!existing && isEditableParked(existing);
		if (!existing || !stillParked) return null;
		const replaced: OfflineExpense = {
			...expense,
			amount: roundToMinorUnit(expense.amount, expense.currency),
			id: existing.id,
			...(clientId !== undefined && { clientId }),
			timestamp: existing.timestamp,
			synced: false,
			version: OFFLINE_STORAGE_VERSION
		};
		return expenses.map(entry => (entry.id === id ? replaced : entry));
	});
	if (saved && !stillParked) {
		await undoPhotos();
		return 'not-parked';
	}
	if (!saved) {
		await undoPhotos();
		return 'failed';
	}
	if (parked.clientId && clientId !== parked.clientId) {
		await deletePendingPhotos(parked.clientId).catch(() => undefined);
	}
	return 'saved';
}

export async function removeOfflineExpense(id: string): Promise<void> {
	let removed: OfflineExpense | undefined;
	const saved = await changeQueue(expenses => {
		removed = expenses.find(expense => expense.id === id);
		return expenses.filter(expense => expense.id !== id);
	});
	const clientId = (removed as OfflineExpense | undefined)?.clientId;
	if (saved && clientId) {
		deletePendingPhotos(clientId).catch(() => undefined);
	}
}

function hasPhotoStore(): boolean {
	return browser && typeof indexedDB !== 'undefined';
}

function openPhotoDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(PHOTO_DB_NAME, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(PHOTO_STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function runPhotoStore<T>(
	mode: 'readonly' | 'readwrite',
	operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
	const db = await openPhotoDb();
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

export async function loadPendingPhotos(clientId: string): Promise<File[]> {
	if (!hasPhotoStore()) return [];
	const photos = await runPhotoStore<unknown>('readonly', store => store.get(clientId));
	return Array.isArray(photos) ? photos : [];
}

export async function deletePendingPhotos(clientId: string): Promise<void> {
	if (!hasPhotoStore()) return;
	await runPhotoStore('readwrite', store => store.delete(clientId));
}

export function getPendingExpenses(): OfflineExpense[] {
	return loadOfflineExpenses().filter(expense => !expense.synced && !expense.needsAttention);
}

export function getNeedsAttentionExpenses(): OfflineExpense[] {
	return loadOfflineExpenses().filter(expense => !expense.synced && expense.needsAttention);
}

function updateEntry(
	id: string,
	update: (expense: OfflineExpense) => OfflineExpense
): Promise<boolean> {
	return changeQueue(expenses =>
		expenses.map(expense => (expense.id === id ? update(expense) : expense))
	);
}

export function markExpenseNeedsAttention(
	id: string,
	reason?: string,
	serverId?: string
): Promise<boolean> {
	return updateEntry(id, expense => ({
		...expense,
		needsAttention: true,
		lastError: undefined,
		...(reason !== undefined && { attentionReason: reason }),
		...(serverId !== undefined && { serverId })
	}));
}

export function clearNeedsAttention(id: string): Promise<boolean> {
	return updateEntry(id, expense => ({
		...expense,
		needsAttention: false,
		attentionReason: undefined,
		lastError: undefined
	}));
}

export function noteSyncError(id: string, message: string): Promise<boolean> {
	return updateEntry(id, expense => ({ ...expense, lastError: message }));
}

export function markExpenseAsSynced(id: string, serverId?: string): Promise<boolean> {
	return updateEntry(id, expense => ({
		...expense,
		synced: true,
		...(serverId !== undefined && { serverId })
	}));
}

export function clearSyncedExpenses(): Promise<boolean> {
	return changeQueue(expenses => expenses.filter(expense => !expense.synced));
}
