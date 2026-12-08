import { offlineChangeQueue, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { toBackendExpense } from '#lib/services/api-transformer.ts';
import { browser } from '$app/env';
import { fromMinor, toMinor } from '#lib/utils/formatters.ts';
import type {
	ChargerType,
	Expense,
	ExpenseCategory,
	LocationPrecision,
	Vehicle
} from '#lib/types/index.ts';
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
	latE6?: number;
	lngE6?: number;
	locPrecision?: LocationPrecision;
	sourceType?: string;
	sourceId?: string;
	timestamp: number;
	synced: boolean;
	needsAttention?: boolean;
	attentionReason?: string;
	lastError?: string;
	serverId?: string;
	version?: string;
	kind?: 'create';
}

export interface ExpenseChanges {
	vehicleId?: string;
	tags?: string[];
	category?: string;
	amount?: number;
	currency?: string;
	date?: string;
	mileage?: number | null;
	volume?: number | null;
	charge?: number | null;
	fuelType?: string | null;
	chargerType?: ChargerType | null;
	missedFillup?: boolean;
	description?: string | null;
	location?: string | null;
	latE6?: number | null;
	lngE6?: number | null;
}

export interface OfflineExpenseChange {
	kind: 'update' | 'delete';
	id: string;
	vehicleId: string;
	serverId?: string;
	baseUpdatedAt?: string;
	changes?: ExpenseChanges;
	timestamp: number;
	needsAttention?: boolean;
	attentionReason?: string;
	lastError?: string;
}

export type OutboxEntry = OfflineExpense | OfflineExpenseChange;

export interface SyncedExpenseRef {
	serverId: string;
	vehicleId: string;
	updatedAt: string;
}

export type ChangeTarget = SyncedExpenseRef | { entryId: string };

export function isQueuedChange(entry: OutboxEntry): entry is OfflineExpenseChange {
	return entry.kind === 'update' || entry.kind === 'delete';
}

const CHANGE_FIELDS = [
	'vehicleId',
	'tags',
	'category',
	'amount',
	'currency',
	'date',
	'mileage',
	'volume',
	'charge',
	'fuelType',
	'chargerType',
	'missedFillup',
	'description',
	'location',
	'latE6',
	'lngE6'
] as const satisfies readonly (keyof ExpenseChanges & keyof OfflineExpense)[];

function withWholePoint(
	changes: Record<string, unknown>,
	source: Partial<Record<'latE6' | 'lngE6', number | null | undefined>>
): void {
	if (!('latE6' in changes) && !('lngE6' in changes)) return;
	const lat = source.latE6 ?? null;
	const lng = source.lngE6 ?? null;
	const cleared = lat === null || lng === null;
	changes['latE6'] = cleared ? null : lat;
	changes['lngE6'] = cleared ? null : lng;
}

export function applyExpenseChanges<T extends object>(base: T, changes: ExpenseChanges): T {
	const next = { ...base } as Record<string, unknown>;
	for (const field of CHANGE_FIELDS) {
		if (!(field in changes)) continue;
		const value = changes[field];
		if (value === null) delete next[field];
		else next[field] = value;
	}
	return next as T;
}

function editedFields(sent: OfflineExpense, now: OfflineExpense): ExpenseChanges | null {
	const changes: Record<string, unknown> = {};
	for (const field of CHANGE_FIELDS) {
		if (JSON.stringify(sent[field]) !== JSON.stringify(now[field])) {
			storeField(changes, field, now[field]);
		}
	}
	withWholePoint(changes, now);
	return Object.keys(changes).length > 0 ? (changes as ExpenseChanges) : null;
}

const CLEARABLE_FIELDS: ReadonlySet<string> = new Set([
	'mileage',
	'volume',
	'charge',
	'fuelType',
	'chargerType',
	'description',
	'location',
	'latE6',
	'lngE6'
]);

function storeField(stored: Record<string, unknown>, field: string, value: unknown): void {
	const blank = value === undefined || value === null || value === '';
	if (!blank) stored[field] = value;
	else if (CLEARABLE_FIELDS.has(field)) stored[field] = null;
}

function storableChanges(changes: ExpenseChanges): ExpenseChanges {
	const stored: Record<string, unknown> = {};
	for (const field of CHANGE_FIELDS) {
		if (field in changes) storeField(stored, field, changes[field]);
	}
	withWholePoint(stored, changes);
	if (typeof stored['amount'] === 'number') {
		stored['amount'] = roundToMinorUnit(stored['amount'], changes.currency);
	}
	return stored as ExpenseChanges;
}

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
			...(expense.latE6 !== undefined &&
				expense.lngE6 !== undefined && { latE6: expense.latE6, lngE6: expense.lngE6 }),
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
		publishQueue([]);
		queueReady = loadOutbox(userId);
		return;
	}
	queueReady = Promise.resolve();
	if (userId) adoptUnscopedQueue();
	publishQueue(loadEntries());
	if (userId) notifyQueueLoaded();
}

function publishQueue(entries: OutboxEntry[]): void {
	const creates: OfflineExpense[] = [];
	const changes: OfflineExpenseChange[] = [];
	for (const entry of entries) {
		if (isQueuedChange(entry)) changes.push(entry);
		else creates.push(entry);
	}
	offlineExpenseQueue.current = creates;
	offlineChangeQueue.current = changes;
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
		if (owner === outboxOwner) publishQueue(stored.map(normalizeEntry));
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
	let loaded: OutboxEntry[] | null = null;
	try {
		loaded = await moveLocalQueueToOutbox(owner);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to open the offline outbox:', error);
	}
	if (queueOwner !== owner) return;
	outboxBroken = !loaded;
	if (loaded) {
		outboxOwner = owner;
		publishQueue(loaded);
	} else {
		adoptUnscopedQueue();
		publishQueue(loadEntries());
	}
	notifyQueueLoaded();
}

function parseQueue(stored: string): OutboxEntry[] | null {
	try {
		const parsed: unknown = JSON.parse(stored);
		return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : null;
	} catch {
		return null;
	}
}

function readLocalQueue(key: string): OutboxEntry[] | null {
	const stored = localStorage.getItem(key);
	if (!stored) return null;
	const rows = parseQueue(stored);
	if (!rows) stashCorruptedBlob(key);
	return rows;
}

async function moveLocalQueueToOutbox(owner: string): Promise<OutboxEntry[]> {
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
		return [...rows, ...added].map(normalizeEntry);
	});
	for (const source of sources) {
		if (source.rows && localStorage.getItem(source.key) === source.raw) {
			localStorage.removeItem(source.key);
		}
	}
	return stored.map(normalizeEntry);
}

function adoptUnscopedQueue(): void {
	if (!browser) return;
	try {
		const unscoped = localStorage.getItem(OFFLINE_STORAGE_KEY);
		if (!unscoped) return;
		const adopted: OutboxEntry[] = JSON.parse(unscoped);
		const owned = loadEntries();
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

export function addCachedVehicle(vehicle: Vehicle, requestedFor: string | null): void {
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY) ?? [];
	if (cached.some(v => v.id === vehicle.id)) return;
	writeOwnerCache(VEHICLE_CACHE_KEY, [...cached, vehicle], requestedFor);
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

export const BACK_DRAFTS_KEY = 'vroom:back-drafts';

export function clearOfflineCaches(owner: string | null = queueOwner): void {
	if (!browser || !owner) return;
	try {
		sessionStorage.removeItem(BACK_DRAFTS_KEY);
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

function normalizeEntry(entry: OutboxEntry): OutboxEntry {
	return isQueuedChange(entry) ? entry : normalizeQueued(entry);
}

export function loadOfflineExpenses(owner: string | null = queueOwner): OfflineExpense[] {
	if (owner !== null && owner === outboxOwner) return offlineExpenseQueue.current;
	return loadEntries(owner).filter(entry => !isQueuedChange(entry));
}

export function loadOfflineChanges(owner: string | null = queueOwner): OfflineExpenseChange[] {
	if (owner !== null && owner === outboxOwner) return offlineChangeQueue.current;
	return loadEntries(owner).filter(isQueuedChange);
}

function loadEntries(owner: string | null = queueOwner): OutboxEntry[] {
	if (!browser) return [];
	if (owner !== null && owner === outboxOwner) {
		return [...offlineExpenseQueue.current, ...offlineChangeQueue.current];
	}

	try {
		const stored = localStorage.getItem(queueStorageKey(owner));
		if (!stored) return [];

		const entries: OutboxEntry[] = JSON.parse(stored);

		return entries.map(normalizeEntry);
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

function saveLocalQueue(entries: OutboxEntry[], owner: string | null): boolean {
	try {
		localStorage.setItem(queueStorageKey(owner), JSON.stringify(entries));
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline expenses:', error);
		return false;
	}

	if (owner === queueOwner) publishQueue(entries);
	return true;
}

type QueueChange = (entries: OutboxEntry[]) => OutboxEntry[] | null;

function changeLocalQueue(change: QueueChange, owner: string | null): boolean {
	const next = change(loadEntries(owner));
	return next === null || saveLocalQueue(next, owner);
}

async function changeOutbox(change: QueueChange, owner: string): Promise<boolean> {
	if (owner === queueOwner) await queueReady;
	if (owner === queueOwner && outboxOwner !== owner) return changeLocalQueue(change, owner);
	try {
		const stored = await updateOutbox(owner, rows => change(rows.map(normalizeEntry)));
		if (owner === outboxOwner) publishQueue(stored.map(normalizeEntry));
		outboxChannel?.postMessage(owner);
		return true;
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save offline expenses:', error);
		return false;
	}
}

function changeQueue(change: QueueChange, owner: string | null = queueOwner): Promise<boolean> {
	if (!browser) return Promise.resolve(false);
	if (owner === null || !hasOutboxDb() || outboxBroken) {
		return Promise.resolve(changeLocalQueue(change, owner));
	}
	const write = outboxWrites.then(() => changeOutbox(change, owner));
	outboxWrites = write.catch(() => undefined);
	return write;
}

export function saveOfflineExpenses(
	expenses: OutboxEntry[],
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

	if (!(await hasRoomForQueuedPhotos(photos))) return false;
	if (!(await savePendingPhotos(clientId, photos))) return false;

	const queued = await changeQueue(expenses => [...expenses, offlineExpense], owner);
	if (!queued && photos.length > 0) await deletePendingPhotos(clientId).catch(() => undefined);
	return queued;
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
		stillParked = !!existing && !isQueuedChange(existing) && isEditableParked(existing);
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
	let removed: OutboxEntry | undefined;
	const saved = await changeQueue(expenses => {
		removed = expenses.find(expense => expense.id === id);
		return expenses.filter(expense => expense.id !== id);
	});
	const clientId = createClientId(removed);
	if (saved && clientId) {
		deletePendingPhotos(clientId).catch(() => undefined);
	}
}

export function countUnsyncedItems(): number {
	return loadOfflineExpenses().filter(expense => !expense.synced).length + loadOfflineChanges().length;
}

export async function clearOfflineQueue(owner: string): Promise<boolean> {
	if (!browser) return false;
	let removed: OutboxEntry[] = [];
	const saved = await changeQueue(entries => {
		removed = entries;
		return entries.length > 0 ? [] : null;
	}, owner);
	try {
		localStorage.removeItem(queueStorageKey(owner));
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the offline queue:', error);
	}
	const photos = removed.flatMap(entry => createClientId(entry) ?? []);
	await Promise.allSettled(photos.map(deletePendingPhotos));
	return saved;
}

function createClientId(entry: OutboxEntry | undefined): string | undefined {
	return entry && !isQueuedChange(entry) ? entry.clientId : undefined;
}

function isUnsentCreate(entry: OutboxEntry): entry is OfflineExpense {
	return !isQueuedChange(entry) && !entry.synced && !entry.serverId;
}

function queuedChangeFor(
	entries: OutboxEntry[],
	serverId: string
): OfflineExpenseChange | undefined {
	return entries.find(
		(entry): entry is OfflineExpenseChange => isQueuedChange(entry) && entry.serverId === serverId
	);
}

function newChangeId(): string {
	return `change_${Date.now()}_${crypto.randomUUID()}`;
}

function replaceEntry(entries: OutboxEntry[], id: string, next: OutboxEntry): OutboxEntry[] {
	return entries.map(entry => (entry.id === id ? next : entry));
}

function clearFailure<T extends OutboxEntry>(entry: T): T {
	return { ...entry, needsAttention: false, attentionReason: undefined, lastError: undefined };
}

export async function queueExpenseEdit(
	target: ChangeTarget,
	changes: ExpenseChanges,
	owner: string | null = queueOwner
): Promise<boolean> {
	const stored = storableChanges(changes);
	let queued = false;
	const saved = await changeQueue(entries => {
		if ('entryId' in target) {
			const create = entries.find(entry => entry.id === target.entryId);
			if (!create || !isUnsentCreate(create)) return null;
			queued = true;
			return replaceEntry(entries, create.id, applyExpenseChanges(create, stored));
		}
		const existing = queuedChangeFor(entries, target.serverId);
		if (existing?.kind === 'delete') return null;
		queued = true;
		if (existing) {
			return replaceEntry(entries, existing.id, {
				...clearFailure(existing),
				changes: { ...existing.changes, ...stored }
			});
		}
		return [
			...entries,
			{
				kind: 'update',
				id: newChangeId(),
				serverId: target.serverId,
				vehicleId: target.vehicleId,
				baseUpdatedAt: target.updatedAt,
				changes: stored,
				timestamp: Date.now()
			}
		];
	}, owner);
	return saved && queued;
}

export async function queueExpenseDelete(
	target: ChangeTarget,
	owner: string | null = queueOwner
): Promise<boolean> {
	let queued = false;
	let photosOf: string | undefined;
	const saved = await changeQueue(entries => {
		if ('entryId' in target) {
			const create = entries.find(entry => entry.id === target.entryId);
			if (!create || !isUnsentCreate(create)) return null;
			queued = true;
			photosOf = create.clientId;
			return replaceEntry(entries, create.id, {
				kind: 'delete',
				id: create.id,
				vehicleId: create.vehicleId,
				timestamp: create.timestamp
			});
		}
		const existing = queuedChangeFor(entries, target.serverId);
		queued = true;
		if (existing?.kind === 'delete') return null;
		if (existing) {
			const { changes: _dropped, ...rest } = clearFailure(existing);
			return replaceEntry(entries, existing.id, { ...rest, kind: 'delete' });
		}
		return [
			...entries,
			{
				kind: 'delete',
				id: newChangeId(),
				serverId: target.serverId,
				vehicleId: target.vehicleId,
				baseUpdatedAt: target.updatedAt,
				timestamp: Date.now()
			}
		];
	}, owner);
	if (saved && photosOf) deletePendingPhotos(photosOf).catch(() => undefined);
	return saved && queued;
}

function changesSince(sent: OfflineExpenseChange, now: OfflineExpenseChange): ExpenseChanges {
	const later: Record<string, unknown> = {};
	const before: Record<string, unknown> = { ...sent.changes };
	for (const [field, value] of Object.entries(now.changes ?? {})) {
		if (JSON.stringify(before[field]) !== JSON.stringify(value)) later[field] = value;
	}
	return later as ExpenseChanges;
}

export function settleSentChange(
	sent: OfflineExpenseChange,
	updatedAt: string | undefined
): Promise<boolean> {
	return changeQueue(entries => {
		const now = entries.find(entry => entry.id === sent.id);
		if (!now || !isQueuedChange(now)) return null;
		const later = now.kind === 'update' ? changesSince(sent, now) : null;
		const untouched = now.kind === sent.kind && (!later || Object.keys(later).length === 0);
		if (untouched) return entries.filter(entry => entry.id !== sent.id);
		return replaceEntry(entries, sent.id, {
			...now,
			...(later && { changes: later }),
			...(updatedAt && { baseUpdatedAt: updatedAt })
		});
	});
}

export function rebaseQueuedChange(id: string, updatedAt: string | undefined): Promise<boolean> {
	return updateEntry(id, entry =>
		isQueuedChange(entry) ? { ...clearFailure(entry), baseUpdatedAt: updatedAt } : entry
	);
}

export function dropUnsentDeletes(sending: ReadonlySet<string>): Promise<boolean> {
	return changeQueue(entries => {
		const kept = entries.filter(
			entry => !isQueuedChange(entry) || !!entry.serverId || sending.has(entry.id)
		);
		return kept.length === entries.length ? null : kept;
	});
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

export const MAX_QUEUED_PHOTOS = 30;
export const MAX_QUEUED_PHOTO_BYTES = 150 * 1024 * 1024;

export interface QueuedPhotoTotals {
	count: number;
	bytes: number;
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

export function getPendingExpenses(): OfflineExpense[] {
	return loadOfflineExpenses().filter(expense => !expense.synced && !expense.needsAttention);
}

export function getNeedsAttentionExpenses(): OfflineExpense[] {
	return loadOfflineExpenses().filter(expense => !expense.synced && expense.needsAttention);
}

export function getPendingChanges(): OfflineExpenseChange[] {
	return loadOfflineChanges().filter(change => !change.needsAttention);
}

export function getParkedChanges(): OfflineExpenseChange[] {
	return loadOfflineChanges().filter(change => change.needsAttention);
}

function updateEntry(id: string, update: (entry: OutboxEntry) => OutboxEntry): Promise<boolean> {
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
	return updateEntry(id, clearFailure);
}

export function noteSyncError(id: string, message: string): Promise<boolean> {
	return updateEntry(id, expense => ({ ...expense, lastError: message }));
}

export interface SentCreate {
	expense: OfflineExpense;
	updatedAt: string | undefined;
}

function settleSentCreate(
	entry: OutboxEntry,
	serverId: string | undefined,
	sent: SentCreate | undefined
): OutboxEntry {
	if (isQueuedChange(entry)) {
		if (entry.serverId || !serverId || !sent) return entry;
		return { ...entry, serverId, ...(sent.updatedAt && { baseUpdatedAt: sent.updatedAt }) };
	}
	const edited = sent && serverId ? editedFields(sent.expense, entry) : null;
	if (edited && serverId) {
		return {
			kind: 'update',
			id: entry.id,
			serverId,
			vehicleId: entry.vehicleId,
			...(sent?.updatedAt && { baseUpdatedAt: sent.updatedAt }),
			changes: edited,
			timestamp: entry.timestamp
		};
	}
	return { ...entry, synced: true, ...(serverId !== undefined && { serverId }) };
}

export function markExpenseAsSynced(
	id: string,
	serverId?: string,
	sent?: SentCreate
): Promise<boolean> {
	return updateEntry(id, entry => settleSentCreate(entry, serverId, sent));
}

const POINT_FIELDS = ['latE6', 'lngE6', 'locPrecision'] as const;

function withoutFields<T extends object>(value: T, fields: readonly string[]): T {
	const copy = { ...value } as Record<string, unknown>;
	for (const field of fields) delete copy[field];
	return copy as T;
}

export function clearQueuedLocations(labels: boolean): Promise<boolean> {
	const fields: readonly string[] = labels ? [...POINT_FIELDS, 'location'] : POINT_FIELDS;
	const touches = (value: object) => fields.some(field => field in value);
	return changeQueue(entries => {
		if (!entries.some(entry => touches(isQueuedChange(entry) ? (entry.changes ?? {}) : entry))) {
			return null;
		}
		return entries.flatMap((entry): OutboxEntry[] => {
			if (!isQueuedChange(entry)) return [withoutFields(entry, fields)];
			if (!entry.changes || !touches(entry.changes)) return [entry];
			const changes = withoutFields(entry.changes, fields);
			return Object.keys(changes).length === 0 ? [] : [{ ...entry, changes }];
		});
	});
}

export function clearSyncedExpenses(): Promise<boolean> {
	return changeQueue(entries => entries.filter(entry => isQueuedChange(entry) || !entry.synced));
}
