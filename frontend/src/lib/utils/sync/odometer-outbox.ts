import { odometerApi } from '#lib/services/odometer-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { noteQueuedReadings, readingsKey } from './sync-manager';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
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

async function readings(
	owner: string,
	change: (stored: QueuedReading[]) => QueuedReading[] | null
): Promise<QueuedReading[]> {
	const rows = await updateOutbox<QueuedReading>(readingsKey(owner), change);
	noteQueuedReadings(rows.length);
	return rows;
}

export function loadQueuedReadings(owner: string): Promise<QueuedReading[]> {
	return readings(owner, () => null).catch(() => []);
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
		return true;
	} catch {
		await deletePendingPhotos(reading.clientId).catch(() => undefined);
		return false;
	}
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
	for (const reading of await loadQueuedReadings(owner)) {
		const { vehicleId, photos, ...data } = reading;
		try {
			const entry = await odometerApi.create(vehicleId, data);
			if (photos) await uploadPhotos(reading.clientId, entry.id);
		} catch (error) {
			if (classifySyncFailure(error) !== 'terminal') return false;
			appStore.addNotification({
				type: 'error',
				urgent: true,
				message: `Your odometer reading of ${formatNumber(reading.odometer, 0)} from ${formatDate(reading.recordedAt)} wasn't saved`,
				description: userFacingErrorMessage(error),
				duration: Number.POSITIVE_INFINITY
			});
		}
		await forget(owner, reading.clientId);
	}
	return true;
}
