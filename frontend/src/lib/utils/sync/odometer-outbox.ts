import { odometerApi } from '#lib/services/odometer-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { noteQueued, syncManager } from './sync-manager';
import { OUTBOXES, type OutboxQueue } from './outboxes';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	currentOfflineQueueOwner,
	deletePendingPhotos,
	hasRoomForQueuedPhotos,
	loadPendingPhotos,
	savePendingPhotos
} from '#lib/utils/offline-storage.ts';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';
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
	const rows = await updateOutbox<QueuedRow>(OUTBOXES.readings.key(owner), change);
	noteQueued('readings', rows.length);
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

const DELETE_QUEUED =
	"This reading will be deleted when you're back online, so it can't be changed now.";

export async function queueReadingChange(
	owner: string,
	change: Omit<QueuedReadingChange, 'clientId'>
): Promise<boolean | string> {
	let deleting = false;
	try {
		await readings(owner, rows => {
			const same = (row: QueuedRow): row is QueuedReadingChange =>
				isChange(row) && row.entryId === change.entryId;
			const earlier = rows.filter(same)[0];
			deleting = change.kind === 'update' && earlier?.kind === 'delete';
			if (deleting) return null;
			return [
				...rows.filter(row => !same(row)),
				{ ...(change.kind === 'update' && earlier), ...change, clientId: crypto.randomUUID() }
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

async function uploadPhotos(clientId: string, entryId: string, owner: string): Promise<void> {
	const photos = await loadPendingPhotos(clientId);
	for (const [index, file] of photos.entries()) {
		await odometerApi.uploadPhoto(entryId, file, queuedFor(owner)).catch((error: unknown) => {
			if (classifySyncFailure(error) !== 'terminal') throw error;
		});
		await savePendingPhotos(clientId, photos.slice(index + 1));
	}
}

export async function sendReadings(): Promise<boolean> {
	const owner = currentOfflineQueueOwner();
	if (!owner) return true;
	const switched = () => currentOfflineQueueOwner() !== owner;
	const tried = new Set<string>();
	for (;;) {
		if (switched()) return true;
		const row = (await loadRows(owner)).find(item => !tried.has(item.clientId));
		if (!row) return true;
		tried.add(row.clientId);
		let version: string | undefined;
		try {
			version = await send(row, owner);
		} catch (error) {
			if (switched() || classifySyncFailure(error) !== 'terminal') return switched();
			let refusal = error;
			const applied = await appliedAnyway(row, error).catch((lookup: unknown) => {
				if (classifySyncFailure(lookup) !== 'terminal') return null;
				refusal = lookup;
				return false as const;
			});
			if (applied === null || switched()) return switched();
			if (applied === false) announceRefusal(row, refusal);
			else version = applied;
		}
		if (switched()) return true;
		await forget(owner, row.clientId);
		if (version && isChange(row)) await moveToVersion(owner, row.entryId, version);
	}
}

export const outbox: OutboxQueue = {
	load: loadQueuedReadings,
	clear: clearQueuedReadings,
	send: sendReadings
};

async function moveToVersion(owner: string, entryId: string, version: string): Promise<void> {
	await readings(owner, rows =>
		rows.map(row =>
			isChange(row) && row.entryId === entryId ? { ...row, expectedUpdatedAt: version } : row
		)
	);
}

async function appliedAnyway(row: QueuedRow, error: unknown): Promise<string | undefined | false> {
	if (!isChange(row)) return false;
	if (row.kind === 'delete') return isGone(error) ? undefined : false;
	if (!(error instanceof ApiError && error.code === 'ODOMETER_CHANGED')) return false;
	const entry = await odometerApi.getEntry(row.entryId);
	const fields = ['odometer', 'note', 'driverId', 'latE6', 'lngE6'] as const;
	const same =
		!!entry &&
		new Date(entry.recordedAt).getTime() === new Date(row.recordedAt).getTime() &&
		fields.every(
			field => row[field] === undefined || (row[field] ?? null) === (entry[field] ?? null)
		);
	return same ? entry.updatedAt : false;
}

async function send(row: QueuedRow, owner: string): Promise<string | undefined> {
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
	return (await odometerApi.update(entryId, { ...data, expectedUpdatedAt }, as)).updatedAt;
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
