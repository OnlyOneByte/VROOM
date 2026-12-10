import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-storage.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { UpdateVehicleRequest, Vehicle } from '#lib/types/index.ts';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';
import { noteQueuedVehicleEdits, syncManager, vehiclesKey } from './sync-manager';

export type VehicleChanges = Omit<
	UpdateVehicleRequest,
	'unitPreferences' | 'confirmUnitChange' | 'expectedUpdatedAt'
>;

export interface QueuedVehicleEdit {
	clientId: string;
	vehicleId: string;
	name: string;
	expectedUpdatedAt?: string;
	payload: VehicleChanges;
}

async function edits(
	owner: string,
	change: (stored: QueuedVehicleEdit[]) => QueuedVehicleEdit[] | null
): Promise<QueuedVehicleEdit[]> {
	const rows = await updateOutbox<QueuedVehicleEdit>(vehiclesKey(owner), change);
	noteQueuedVehicleEdits(rows.length);
	return rows;
}

export function loadQueuedVehicleEdits(owner: string): Promise<QueuedVehicleEdit[]> {
	return edits(owner, () => null).catch(() => []);
}

export async function clearQueuedVehicleEdits(owner: string): Promise<void> {
	await edits(owner, () => []).catch(() => undefined);
}

export async function queueVehicleEdit(
	owner: string,
	change: Omit<QueuedVehicleEdit, 'clientId'>
): Promise<boolean> {
	try {
		await edits(owner, rows => {
			const earlier = rows.find(row => row.vehicleId === change.vehicleId);
			return [
				...rows.filter(row => row !== earlier),
				{
					...change,
					clientId: crypto.randomUUID(),
					expectedUpdatedAt: earlier ? earlier.expectedUpdatedAt : change.expectedUpdatedAt,
					payload: { ...earlier?.payload, ...change.payload }
				}
			];
		});
	} catch {
		return false;
	}
	appStore.addNotification({
		type: 'info',
		message: "Vehicle changes saved on this device. They sync when you're back online."
	});
	syncManager.requestAutoSync();
	return true;
}

async function forget(owner: string, clientId: string): Promise<void> {
	await edits(owner, rows => rows.filter(row => row.clientId !== clientId));
}

export const forgetQueuedVehicleEdit = forget;

async function moveToVersion(owner: string, vehicleId: string, version: string): Promise<void> {
	await edits(owner, rows =>
		rows.map(row => (row.vehicleId === vehicleId ? { ...row, expectedUpdatedAt: version } : row))
	);
}

const GONE = 'gone';

export async function sendVehicleEdits(): Promise<boolean> {
	const owner = currentOfflineQueueOwner();
	if (!owner) return true;
	const switched = () => currentOfflineQueueOwner() !== owner;
	for (const row of await loadQueuedVehicleEdits(owner)) {
		if (switched()) return false;
		let version: string | undefined;
		try {
			const saved = await vehicleApi.updateVehicle(
				row.vehicleId,
				{ ...row.payload, expectedUpdatedAt: row.expectedUpdatedAt },
				queuedFor(owner)
			);
			appStore.updateVehicle(saved.id, saved);
			version = saved.updatedAt;
		} catch (error) {
			if (switched() || classifySyncFailure(error) !== 'terminal') return false;
			let refusal = error;
			const applied = await appliedAnyway(row, error).catch((lookup: unknown) => {
				if (classifySyncFailure(lookup) !== 'terminal') return null;
				refusal = lookup;
				return false as const;
			});
			if (applied === null || switched()) return false;
			if (applied === false || applied === GONE) announceRefusal(row, refusal, applied === GONE);
			else version = applied;
		}
		if (switched()) return false;
		await forget(owner, row.clientId);
		if (version) await moveToVersion(owner, row.vehicleId, version);
	}
	return true;
}

const isGone = (error: unknown) => error instanceof ApiError && error.statusCode === 404;
const isChanged = (error: unknown) => error instanceof ApiError && error.code === 'VEHICLE_CHANGED';

async function appliedAnyway(
	row: QueuedVehicleEdit,
	error: unknown
): Promise<string | false | typeof GONE> {
	if (isGone(error)) return GONE;
	if (!isChanged(error)) return false;
	const current = await vehicleApi.getVehicle(row.vehicleId, { fresh: true }).catch(lookup => {
		if (isGone(lookup)) return null;
		throw lookup;
	});
	if (!current) return GONE;
	return matches(row.payload, current) ? (current.updatedAt ?? false) : false;
}

function matches(changes: VehicleChanges, current: Vehicle): boolean {
	const stored: Record<string, unknown> = { ...current };
	return Object.entries(changes).every(([key, value]) => {
		const server = stored[key] ?? null;
		if (key === 'purchaseDate' && value && server) {
			return new Date(value as string).getTime() === new Date(server as string).getTime();
		}
		return JSON.stringify(value ?? null) === JSON.stringify(server);
	});
}

function announceRefusal(row: QueuedVehicleEdit, error: unknown, gone: boolean): void {
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message: `Your changes to ${row.name} weren't saved`,
		description: gone
			? 'It was deleted elsewhere.'
			: isChanged(error)
				? 'It was changed on another device. Open it to check it, then try again.'
				: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY
	});
}
