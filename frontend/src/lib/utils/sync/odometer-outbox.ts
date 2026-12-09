import { odometerApi } from '#lib/services/odometer-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { noteQueuedReadings, readingsKey, syncManager } from './sync-manager';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	currentOfflineQueueOwner,
	deletePendingPhotos,
	hasRoomForQueuedPhotos,
	loadPendingPhotos,
	savePendingPhotos
} from '#lib/utils/offline-storage.ts';
import { classifySyncFailure } from './classify-failure';
import { appStore } from '#lib/stores/app.svelte.ts';
import { formatDate, formatNumber } from '#lib/utils/formatters.ts';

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

const isChange = (row: QueuedRow): row is QueuedReadingChange => 'kind' in row;

async function readings(
	owner: string,
	change: (stored: QueuedRow[]) => QueuedRow[] | null
): Promise<QueuedRow[]> {
	const rows = await updateOutbox<QueuedRow>(readingsKey(owner), change);
	noteQueuedReadings(rows.length);
	return rows;
}

function loadRows(owner: string): Promise<QueuedRow[]> {
	return readings(owner, () => null).catch(() => []);
}

export async function loadQueuedReadings(owner: string): Promise<QueuedReading[]> {
	return (await loadRows(owner)).filter((row): row is QueuedReading => !isChange(row));
}

export async function loadQueuedChanges(owner: string): Promise<QueuedReadingChange[]> {
	return (await loadRows(owner)).filter(isChange);
}

export async function queueReadingChange(
	owner: string,
	change: Omit<QueuedReadingChange, 'clientId'>
): Promise<boolean> {
	try {
		await readings(owner, rows => {
			const same = (row: QueuedRow): row is QueuedReadingChange =>
				isChange(row) && row.entryId === change.entryId;
			const earlier =
				change.kind === 'update' ? rows.filter(same).find(row => row.kind === 'update') : undefined;
			return [
				...rows.filter(row => !same(row)),
				{ ...earlier, ...change, clientId: `${change.kind}:${change.entryId}` }
			];
		});
	} catch {
		return false;
	}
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
		await readings(owner, rows => [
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

async function forget(owner: string, clientId: string): Promise<void> {
	await readings(owner, rows => rows.filter(row => row.clientId !== clientId));
	await deletePendingPhotos(clientId).catch(() => undefined);
}

export async function clearQueuedReadings(owner: string): Promise<void> {
	const rows = await loadQueuedReadings(owner);
	await readings(owner, () => []).catch(() => undefined);
	await Promise.allSettled(rows.map(row => deletePendingPhotos(row.clientId)));
}

async function uploadPhotos(clientId: string, entryId: string): Promise<void> {
	const photos = await loadPendingPhotos(clientId);
	for (const [index, file] of photos.entries()) {
		await odometerApi.uploadPhoto(entryId, file).catch((error: unknown) => {
			if (classifySyncFailure(error) !== 'terminal') throw error;
		});
		await savePendingPhotos(clientId, photos.slice(index + 1));
	}
}

export async function sendReadings(): Promise<boolean> {
	const owner = currentOfflineQueueOwner();
	if (!owner) return true;
	for (const row of await loadRows(owner)) {
		try {
			await send(row);
		} catch (error) {
			if (classifySyncFailure(error) !== 'terminal') return false;
			if (!(isChange(row) && row.kind === 'delete' && isGone(error))) announceRefusal(row, error);
		}
		await forget(owner, row.clientId);
	}
	return true;
}

async function send(row: QueuedRow): Promise<void> {
	if (!isChange(row)) {
		const { vehicleId, photos, ...data } = row;
		const entry = await odometerApi.create(vehicleId, data);
		if (photos) await uploadPhotos(row.clientId, entry.id);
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
	if (kind === 'delete') await odometerApi.delete(entryId, expectedUpdatedAt);
	else await odometerApi.update(entryId, { ...data, expectedUpdatedAt });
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
			: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY
	});
}
