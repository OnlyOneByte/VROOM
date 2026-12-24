import { odometerApi } from '#lib/services/odometer-api.ts';
import { requestAutoSync } from './auto-sync-request';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	deletePendingPhotos,
	hasRoomForQueuedPhotos,
	loadPendingPhotos,
	savePendingPhotos,
	withPhotoWrites
} from '#lib/utils/sync/outbox-photos.ts';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';
import { defineOutbox, type Settled } from './outbox';
import { appStore } from '#lib/stores/app.svelte.ts';
import { formatDate, formatNumber } from '#lib/utils/formatters.ts';
import type { OdometerEntry } from '#lib/types/index.ts';

export interface QueuedReading {
	clientId: string;
	vehicleId: string;
	odometer: number;
	recordedAt: string;
	note?: string;
	driverId?: string | null;
	latE6?: number;
	lngE6?: number;
	location?: string;
	photos?: number;
}

export interface QueuedReadingChange {
	kind: 'update' | 'delete';
	clientId: string;
	entryId: string;
	vehicleId: string;
	expectedUpdatedAt?: string;
	odometer: number;
	recordedAt: string;
	note?: string;
	driverId?: string | null;
	latE6?: number | null;
	lngE6?: number | null;
	base?: ReadingBase;
	overrides?: boolean;
	adopted?: Field[];
}

const FIELDS = ['odometer', 'recordedAt', 'note', 'driverId', 'latE6', 'lngE6'] as const;
type Field = (typeof FIELDS)[number];
export type ReadingBase = { [K in Field]?: OdometerEntry[K] | null };

type QueuedRow = QueuedReading | QueuedReadingChange;

type Saved = { entryId: string; updatedAt: string; values: ReadingBase; own?: ReadingBase };

type FieldsOf = { [K in Field]?: unknown };

function baseFor(row: FieldsOf, values: ReadingBase | undefined): ReadingBase | undefined {
	if (!values) return undefined;
	return Object.fromEntries(
		FIELDS.filter(field => row[field] !== undefined && field in values).map(field => [
			field,
			values[field]
		])
	);
}

function valuesOf(entry: Pick<OdometerEntry, Field>): ReadingBase {
	return Object.fromEntries(FIELDS.map(field => [field, entry[field] ?? null]));
}

function sameValue(field: Field, a: unknown, b: unknown): boolean {
	if (field === 'recordedAt' && a != null && b != null)
		return new Date(a as string).getTime() === new Date(b as string).getTime();
	return (a ?? null) === (b ?? null);
}

const isChange = (row: QueuedRow): row is QueuedReadingChange => 'kind' in row;

export const outbox = defineOutbox<QueuedRow, Saved>({
	kind: 'readings',
	keepSentIfSwitched: true,
	forgotten: clientId => deletePendingPhotos(clientId).catch(() => undefined),
	send,
	settle,
	dropsWith: () => false,
	moveToVersion: (row, sent) =>
		isChange(row) && row.entryId === sent.entryId ? moveToSent(row, sent) : row,
	announceRefusal: (row, { error }) => announceRefusal(row, error)
});

function moveToSent(row: QueuedReadingChange, sent: Saved): QueuedReadingChange {
	if (!sent.own)
		return { ...row, expectedUpdatedAt: sent.updatedAt, base: startOf(row, sent.values) };
	if (row.kind === 'delete' && !row.base) return row;
	return { ...row, base: { ...row.base, ...startOf(row, sent.own) } };
}

const LOCATION: Field[] = ['latE6', 'lngE6'];

function startOf(
	row: FieldsOf & Pick<QueuedReadingChange, 'kind'>,
	values: ReadingBase | undefined
): ReadingBase | undefined {
	if (row.kind === 'update') return baseFor(row, values);
	return (
		values &&
		Object.fromEntries(
			Object.entries(values).filter(([field]) => !LOCATION.includes(field as Field))
		)
	);
}

function unchangedSince(base: ReadingBase | undefined, entry: OdometerEntry): boolean {
	return (
		!!base &&
		FIELDS.every(field =>
			field in base
				? sameValue(field, base[field], entry[field])
				: LOCATION.includes(field) && entry[field] == null
		)
	);
}

function ownValues(row: QueuedReadingChange): ReadingBase {
	return Object.fromEntries(
		FIELDS.filter(field => row[field] !== undefined && !row.adopted?.includes(field)).map(field => [
			field,
			row[field]
		])
	);
}

export const clearQueuedReadings = outbox.clear;
export const sendReadings = outbox.send;

export function forgetQueuedReadingUpdates(
	owner: string,
	entryId: string,
	version: string | undefined
): Promise<unknown> {
	const stale = (row: QueuedRow) =>
		isChange(row) &&
		row.kind === 'update' &&
		row.entryId === entryId &&
		row.expectedUpdatedAt === version;
	return outbox.update(owner, rows => (rows.some(stale) ? rows.filter(row => !stale(row)) : null));
}

export function clearQueuedReadingLocations(owner: string, labels: boolean): Promise<unknown> {
	const fields = labels ? ['latE6', 'lngE6', 'location'] : ['latE6', 'lngE6'];
	const strip = <T extends object>(value: T): T =>
		Object.fromEntries(Object.entries(value).filter(([key]) => !fields.includes(key))) as T;
	const touches = (row: QueuedRow) =>
		fields.some(field => field in row || (isChange(row) && row.base && field in row.base));
	return outbox.update(owner, rows =>
		rows.some(touches)
			? rows.map(row =>
					touches(row)
						? { ...strip(row), ...(isChange(row) && row.base && { base: strip(row.base) }) }
						: row
				)
			: null
	);
}

export function matchesEntry(row: QueuedReadingChange, entry: Pick<OdometerEntry, Field>): boolean {
	return FIELDS.every(
		field => row[field] === undefined || sameValue(field, row[field], entry[field])
	);
}

function mergeOnto(row: QueuedReadingChange, entry: OdometerEntry): QueuedReadingChange | null {
	const { base } = row;
	if (!base) return null;
	const merged: QueuedReadingChange = {
		...row,
		expectedUpdatedAt: entry.updatedAt,
		base: baseFor(row, valuesOf(entry)),
		adopted: []
	};
	for (const field of FIELDS) {
		if (row[field] === undefined || sameValue(field, row[field], entry[field])) continue;
		if (!(field in base)) return null;
		if (sameValue(field, row[field], base[field])) {
			Object.assign(merged, { [field]: entry[field] });
			merged.adopted?.push(field);
		} else if (!sameValue(field, base[field], entry[field])) return null;
	}
	return merged;
}

export async function loadQueuedReadings(owner: string): Promise<QueuedReading[]> {
	return (await outbox.load(owner)).filter((row): row is QueuedReading => !isChange(row));
}

export async function loadQueuedChanges(owner: string): Promise<QueuedReadingChange[]> {
	return (await outbox.load(owner)).filter(isChange);
}

export const DELETE_QUEUED =
	"This reading will be deleted when you're back online, so it can't be changed now.";

export async function queueReadingChange(
	owner: string,
	change: Omit<QueuedReadingChange, 'clientId'>
): Promise<boolean | string> {
	let deleting = false;
	try {
		await outbox.update(owner, rows => {
			const same = (row: QueuedRow): row is QueuedReadingChange =>
				isChange(row) && row.entryId === change.entryId;
			const earlier = rows.filter(same)[0];
			deleting = change.kind === 'update' && earlier?.kind === 'delete';
			if (deleting) return null;
			const clientId = crypto.randomUUID();
			const fresh = { ...change, base: startOf(change, change.base), clientId };
			if (!(change.kind === 'update' && earlier?.kind === 'update'))
				return [...rows.filter(row => !same(row)), fresh];
			const { base: started } = change;
			const edited = FIELDS.filter(
				field =>
					field in change &&
					!(started && field in started && sameValue(field, change[field], started[field]))
			);
			const merged: QueuedReadingChange = {
				...earlier,
				...Object.fromEntries(edited.map(field => [field, change[field]])),
				expectedUpdatedAt: earlier.expectedUpdatedAt ?? change.expectedUpdatedAt,
				clientId
			};
			merged.base = earlier.base && baseFor(merged, { ...started, ...earlier.base });
			return [...rows.filter(row => !same(row)), merged];
		});
	} catch {
		return false;
	}
	if (deleting) return DELETE_QUEUED;
	announceQueued(
		change.kind === 'delete'
			? "Reading will be deleted when you're back online."
			: "Change saved on this device. It syncs when you're back online."
	);
	return true;
}

function announceQueued(message: string): void {
	appStore.addNotification({ type: 'info', message });
	requestAutoSync();
}

const PHOTOS_FULL =
	'This device is already holding as many photos as it can until they upload. ' +
	"Remove this reading's photos to save it now, or try again once the waiting photos have uploaded.";

export async function queueReading(
	owner: string,
	reading: QueuedReading,
	files: File[],
	{ shrink }: { shrink: boolean }
): Promise<boolean | string> {
	const photos =
		shrink && files.length > 0
			? await import('#lib/utils/shrink-photo.ts')
					.then(module => module.shrinkPhotos(files))
					.catch(() => files)
			: files;
	try {
		if (!(await hasRoomForQueuedPhotos(photos))) return PHOTOS_FULL;
	} catch {
		return false;
	}
	const queued = await withPhotoWrites(() => storeReading(owner, reading, photos));
	if (queued) announceQueued("Reading saved on this device. It syncs when you're back online.");
	return queued;
}

async function storeReading(
	owner: string,
	reading: QueuedReading,
	photos: File[]
): Promise<boolean> {
	if (!(await savePendingPhotos(reading.clientId, photos).catch(() => false))) return false;
	try {
		await outbox.update(owner, rows => [
			...rows.filter(row => row.clientId !== reading.clientId),
			{ ...reading, ...(photos.length > 0 && { photos: photos.length }) }
		]);
		return true;
	} catch {
		await deletePendingPhotos(reading.clientId).catch(() => undefined);
		return false;
	}
}

async function uploadPhotos(clientId: string, entryId: string, owner: string): Promise<void> {
	const photos = await loadPendingPhotos(clientId);
	for (const [index, file] of photos.entries()) {
		await odometerApi.uploadPhoto(entryId, file, queuedFor(owner)).catch((error: unknown) => {
			if (classifySyncFailure(error) !== 'terminal') throw error;
		});
		await savePendingPhotos(clientId, photos.slice(index + 1));
	}
}

async function settle(row: QueuedRow, error: unknown): Promise<Settled<QueuedRow, Saved>> {
	const refused = { kind: 'refused', error, gone: false } as const;
	if (!isChange(row)) return refused;
	if (row.kind === 'delete' && isGone(error)) return { kind: 'sent' };
	if (!(error instanceof ApiError && error.code === 'ODOMETER_CHANGED')) return refused;
	const entry = await odometerApi.getEntry(row.entryId).catch((lookup: unknown) => {
		if (row.kind === 'delete' && isGone(lookup)) return null;
		throw lookup;
	});
	if (!entry) return row.kind === 'delete' ? { kind: 'sent' } : refused;
	if (row.kind === 'delete')
		return {
			kind: 'retry',
			row: {
				...row,
				expectedUpdatedAt: entry.updatedAt,
				overrides: !unchangedSince(row.base, entry)
			}
		};
	if (matchesEntry(row, entry))
		return {
			kind: 'sent',
			saved: {
				entryId: row.entryId,
				updatedAt: entry.updatedAt,
				values: valuesOf(entry),
				own: ownValues(row)
			}
		};
	const merged = mergeOnto(row, entry);
	return merged ? { kind: 'retry', row: merged } : refused;
}

async function send(row: QueuedRow, owner: string): Promise<Saved | undefined> {
	const as = queuedFor(owner);
	if (!isChange(row)) {
		const { vehicleId, photos, ...data } = row;
		const entry = await odometerApi.create(vehicleId, data, as);
		if (photos) await uploadPhotos(row.clientId, entry.id, owner);
		return;
	}
	const {
		kind,
		clientId: _clientId,
		entryId,
		vehicleId: _vehicleId,
		expectedUpdatedAt,
		base: _base,
		overrides,
		adopted,
		...data
	} = row;
	if (kind === 'delete') {
		await odometerApi.delete(entryId, expectedUpdatedAt, as);
		if (overrides)
			appStore.addNotification({
				type: 'info',
				message: `The ${describe(row)} was deleted`,
				description: 'It had been changed on another device. Deleting it removed that change too.'
			});
		return;
	}
	const saved = await odometerApi.update(entryId, { ...data, expectedUpdatedAt }, as);
	return {
		entryId,
		updatedAt: saved.updatedAt,
		values: valuesOf(saved),
		...(adopted && { own: ownValues(row) })
	};
}

function describe(row: QueuedRow): string {
	return `odometer reading of ${formatNumber(row.odometer, 0)} from ${formatDate(row.recordedAt)}`;
}

function isGone(error: unknown): boolean {
	return error instanceof ApiError && error.statusCode === 404;
}

function announceRefusal(row: QueuedRow, error: unknown): void {
	const reading = describe(row);
	const changedElsewhere = error instanceof ApiError && error.code === 'ODOMETER_CHANGED';
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message: !isChange(row)
			? `Your ${reading} wasn't saved`
			: row.kind === 'delete'
				? `The ${reading} wasn't deleted`
				: `Your change to the ${reading} wasn't saved`,
		description: changedElsewhere
			? 'It was changed on another device. Open it to check it, then try again.'
			: isChange(row) && isGone(error)
				? "It was deleted, or you can't open it any more."
				: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY
	});
}
