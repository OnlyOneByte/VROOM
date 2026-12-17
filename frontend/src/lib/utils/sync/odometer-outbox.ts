import { odometerApi } from '#lib/services/odometer-api.ts';
import { syncManager } from './sync-manager';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	deletePendingPhotos,
	hasRoomForQueuedPhotos,
	loadPendingPhotos,
	savePendingPhotos
} from '#lib/utils/offline-storage.ts';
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
}

type QueuedRow = QueuedReading | QueuedReadingChange;

type Saved = { entryId: string; updatedAt: string };

const isChange = (row: QueuedRow): row is QueuedReadingChange => 'kind' in row;

export const outbox = defineOutbox<QueuedRow, Saved>({
	kind: 'readings',
	keepSentIfSwitched: true,
	forgotten: clientId => deletePendingPhotos(clientId).catch(() => undefined),
	send,
	settle,
	dropsWith: () => false,
	moveToVersion: (row, sent) =>
		isChange(row) && row.entryId === sent.entryId
			? { ...row, expectedUpdatedAt: sent.updatedAt }
			: row,
	announceRefusal: (row, { error }) => announceRefusal(row, error)
});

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
	const touches = (row: QueuedRow) => fields.some(field => field in row);
	return outbox.update(owner, rows =>
		rows.some(touches)
			? rows.map(row =>
					touches(row)
						? (Object.fromEntries(
								Object.entries(row).filter(([key]) => !fields.includes(key))
							) as QueuedRow)
						: row
				)
			: null
	);
}

export function matchesEntry(
	row: QueuedReadingChange,
	entry: Pick<OdometerEntry, 'recordedAt' | 'odometer' | 'note' | 'driverId' | 'latE6' | 'lngE6'>
): boolean {
	const fields = ['odometer', 'note', 'driverId', 'latE6', 'lngE6'] as const;
	return (
		new Date(entry.recordedAt).getTime() === new Date(row.recordedAt).getTime() &&
		fields.every(
			field => row[field] === undefined || (row[field] ?? null) === (entry[field] ?? null)
		)
	);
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
			const merging = change.kind === 'update' && earlier?.kind === 'update';
			return [
				...rows.filter(row => !same(row)),
				{
					...(merging && earlier),
					...change,
					...(merging && { expectedUpdatedAt: earlier.expectedUpdatedAt }),
					clientId: crypto.randomUUID()
				}
			];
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
	syncManager.requestAutoSync();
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
		if (!(await savePendingPhotos(reading.clientId, photos))) return false;
	} catch {
		return false;
	}
	try {
		await outbox.update(owner, rows => [
			...rows.filter(row => row.clientId !== reading.clientId),
			{ ...reading, ...(photos.length > 0 && { photos: photos.length }) }
		]);
	} catch {
		await deletePendingPhotos(reading.clientId).catch(() => undefined);
		return false;
	}
	announceQueued("Reading saved on this device. It syncs when you're back online.");
	return true;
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
	if (row.kind === 'delete') return isGone(error) ? { kind: 'sent' } : refused;
	if (!(error instanceof ApiError && error.code === 'ODOMETER_CHANGED')) return refused;
	const entry = await odometerApi.getEntry(row.entryId);
	return entry && matchesEntry(row, entry)
		? { kind: 'sent', saved: { entryId: row.entryId, updatedAt: entry.updatedAt } }
		: refused;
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
		...data
	} = row;
	if (kind === 'delete') {
		await odometerApi.delete(entryId, expectedUpdatedAt, as);
		return;
	}
	const saved = await odometerApi.update(entryId, { ...data, expectedUpdatedAt }, as);
	return { entryId, updatedAt: saved.updatedAt };
}

function isGone(error: unknown): boolean {
	return error instanceof ApiError && error.statusCode === 404;
}

function announceRefusal(row: QueuedRow, error: unknown): void {
	const reading = `odometer reading of ${formatNumber(row.odometer, 0)} from ${formatDate(row.recordedAt)}`;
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
