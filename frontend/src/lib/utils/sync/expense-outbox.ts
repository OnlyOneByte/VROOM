import { offlineChangeQueue, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { toBackendExpense } from '#lib/services/api-transformer.ts';
import { browser } from '$app/env';
import { fromMinor, toMinor } from '#lib/utils/formatters.ts';
import type { ChargerType, ExpenseCategory, LocationPrecision } from '#lib/types/index.ts';
import { allOutboxRows, hasOutboxDb, updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { followOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import {
	discardUnscopedQueue,
	loadLocalQueue,
	moveLocalQueueToOutbox,
	removeLocalQueue,
	saveLocalQueue,
	scopedLocalRows
} from '#lib/utils/offline-storage.ts';
import { CHANGE_FIELDS, applyExpenseChanges } from '#lib/utils/expense-changes.ts';
import {
	type PhotoEdit,
	type PhotoEditSettlement,
	beginPhotoEdit,
	deletePendingPhotos,
	hasPhotoStore,
	hasRoomForQueuedPhotos,
	loadPendingPhotos,
	savePendingPhotos,
	settlePhotoEdit
} from '#lib/utils/sync/outbox-photos.ts';
import {
	settleParkedPhotoEdits,
	settlePhotoEditsNow,
	withPhotoEditLock
} from '#lib/utils/sync/parked-photo-edits.ts';

export { currentOfflineQueueOwner, setOfflineQueueOwner } from '#lib/utils/offline-owner.ts';

const OFFLINE_STORAGE_VERSION = '3.0';

export interface OfflineExpense {
	id: string;
	clientId?: string;
	photoEditId?: string;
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

export { INCOMPLETE_FUEL_REASON } from './incomplete-fuel.ts';

let queueOwner: string | null = null;
let outboxOwner: string | null = null;
let outboxBroken = false;
let queueReady: Promise<void> = Promise.resolve();
let outboxWrites: Promise<unknown> = Promise.resolve();
const loadListeners = new Set<() => void>();

function followOwner(userId: string | null): void {
	if (userId === queueOwner) return;
	if (queueOwner && browser) void settleParkedPhotoEdits(queueOwner);
	queueOwner = userId;
	outboxOwner = null;
	if (userId) discardUnscoped();
	if (userId && browser && hasOutboxDb()) {
		outboxBroken = false;
		publishQueue([]);
		queueReady = loadOutbox(userId);
	} else {
		queueReady = Promise.resolve();
		publishQueue(loadEntries());
		notifyQueueLoaded();
	}
	if (userId && browser) void queueReady.then(() => settleParkedPhotoEdits(userId));
}

function discardUnscoped(): void {
	const clientIds = discardUnscopedQueue<OutboxEntry>().flatMap(
		entry => createClientId(entry) ?? []
	);
	if (clientIds.length > 0) void deleteUnqueuedPhotos(clientIds);
}

function queuedClientIds(rows: unknown[], into: Set<unknown>): void {
	for (const row of rows) {
		if (row && typeof row === 'object' && 'clientId' in row) into.add(row.clientId);
	}
}

async function deleteUnqueuedPhotos(clientIds: string[]): Promise<void> {
	const queued = new Set<unknown>();
	try {
		queuedClientIds(scopedLocalRows(), queued);
		if (hasOutboxDb()) queuedClientIds(await allOutboxRows(), queued);
	} catch {
		return;
	}
	for (const clientId of clientIds) {
		if (!queued.has(clientId)) await deletePendingPhotos(clientId).catch(() => undefined);
	}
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
		const stored = await updateOutbox<OutboxEntry>(owner, () => null);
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
		loaded = await moveLocalQueueToOutbox<OutboxEntry>(owner, normalizeEntry);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to open the offline outbox:', error);
	}
	if (queueOwner !== owner) return;
	outboxBroken = !loaded;
	if (loaded) {
		outboxOwner = owner;
		publishQueue(loaded);
	} else {
		publishQueue(loadEntries());
	}
	notifyQueueLoaded();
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
	return loadLocalQueue(owner, normalizeEntry);
}

function writeLocalQueue(entries: OutboxEntry[], owner: string | null): boolean {
	if (!saveLocalQueue(entries, owner)) return false;
	if (owner === queueOwner) publishQueue(entries);
	return true;
}

type QueueChange = (entries: OutboxEntry[]) => OutboxEntry[] | null;

function changeLocalQueue(change: QueueChange, owner: string | null): boolean {
	const next = change(loadEntries(owner));
	return next === null || writeLocalQueue(next, owner);
}

async function changeOutbox(change: QueueChange, owner: string): Promise<boolean> {
	if (owner === queueOwner) await queueReady;
	if (owner === queueOwner && outboxOwner !== owner) return changeLocalQueue(change, owner);
	try {
		const stored = await updateOutbox<OutboxEntry>(owner, rows => change(rows.map(normalizeEntry)));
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

interface Requeued {
	result: ReplaceParkedResult;
	rowRemains: boolean;
}

async function requeueParked(
	id: string,
	expense: ParkedEdit,
	clientId: string | undefined,
	photoEditId?: string
): Promise<Requeued> {
	let stillParked = false;
	let rowRemains = true;
	const saved = await changeQueue(expenses => {
		const existing = expenses.find(entry => entry.id === id);
		rowRemains = !!existing;
		stillParked = !!existing && !isQueuedChange(existing) && isEditableParked(existing);
		if (!existing || !stillParked) return null;
		const replaced: OfflineExpense = {
			...expense,
			amount: roundToMinorUnit(expense.amount, expense.currency),
			id: existing.id,
			...(clientId !== undefined && { clientId }),
			...(photoEditId !== undefined && { photoEditId }),
			timestamp: existing.timestamp,
			synced: false,
			version: OFFLINE_STORAGE_VERSION
		};
		return expenses.map(entry => (entry.id === id ? replaced : entry));
	});
	if (!saved) return { result: 'failed', rowRemains: true };
	return { result: stillParked ? 'saved' : 'not-parked', rowRemains };
}

function settlementWithoutQueueRead(
	edit: PhotoEdit,
	{ result, rowRemains }: Requeued
): PhotoEditSettlement | null {
	if (result === 'saved') return edit.replaces ? null : { remove: [] };
	if (!rowRemains) return null;
	if (edit.replaces) return { remove: [edit.clientId] };
	return { put: { clientId: edit.clientId, photos: edit.before ?? [] }, remove: [] };
}

async function finishPhotoEdit(edit: PhotoEdit, requeued: Requeued): Promise<void> {
	const settlement = settlementWithoutQueueRead(edit, requeued);
	if (settlement) await settlePhotoEdit(edit, settlement);
	else await settlePhotoEditsNow(edit.owner, edit.entryId).catch(() => false);
}

type ParkedEdit = Omit<
	OfflineExpense,
	'id' | 'clientId' | 'photoEditId' | 'timestamp' | 'synced' | 'version'
>;

export async function replaceParkedExpense(
	id: string,
	expense: ParkedEdit,
	photos: File[] | null
): Promise<ReplaceParkedResult> {
	const parked = findParkedExpense(id);
	if (!parked) return 'not-parked';
	if (!parked.clientId && photos?.length) return 'failed';
	const clientId =
		parked.clientId && !sameVehicleAndDay(parked, expense) ? crypto.randomUUID() : parked.clientId;
	const keepsStoredPhotos = photos === null && clientId === parked.clientId;
	if (photos?.length && !hasPhotoStore()) return 'failed';
	if (keepsStoredPhotos || !clientId || !parked.clientId || !hasPhotoStore()) {
		return (await requeueParked(id, expense, clientId)).result;
	}
	const owner = queueOwner;
	if (!owner) return 'failed';
	const previousClientId = parked.clientId;
	return withPhotoEditLock(async () => {
		const unreadable = photos === null ? 'photos-unreadable' : 'failed';
		if (!(await settlePhotoEditsNow(owner, id).catch(() => false))) return unreadable;
		const moved = clientId !== previousClientId;
		const carried = photos ?? (await loadPendingPhotos(previousClientId).catch(() => null));
		if (carried === null) return 'photos-unreadable';
		const before = moved ? [] : await loadPendingPhotos(clientId).catch(() => null);
		if (before === null) return 'failed';
		const edit: PhotoEdit = {
			editId: crypto.randomUUID(),
			owner,
			entryId: id,
			clientId,
			...(moved ? { replaces: previousClientId } : { before })
		};
		if (!(await beginPhotoEdit(edit, carried))) return 'failed';
		const requeued = await requeueParked(id, expense, clientId, edit.editId);
		await finishPhotoEdit(edit, requeued);
		return requeued.result;
	});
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

export async function takeOfflineQueue(owner: string): Promise<string[]> {
	if (!browser) return [];
	let removed: OutboxEntry[] = [];
	const saved = await changeQueue(entries => {
		removed = entries;
		return entries.length > 0 ? [] : null;
	}, owner);
	if (!saved && removed.length > 0) return [];
	removeLocalQueue(owner);
	await settleParkedPhotoEdits(owner);
	return removed.flatMap(entry => createClientId(entry) ?? []);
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

followOfflineQueueOwner(followOwner);
