import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { UpdateVehicleRequest, Vehicle } from '#lib/types/index.ts';
import { queuedFor } from './queued-for';
import { defineOutbox, type Settled } from './outbox';

export { mayQueue } from './may-queue';
import { syncManager } from './sync-manager';

export type VehicleChanges = Omit<
	UpdateVehicleRequest,
	'unitPreferences' | 'confirmUnitChange' | 'expectedUpdatedAt'
>;

type Base = Record<string, unknown>;

export interface QueuedVehicleEdit {
	clientId: string;
	vehicleId: string;
	name: string;
	expectedUpdatedAt?: string;
	base?: Base;
	payload: VehicleChanges;
}

export const SIGNED_OUT = 'Your session has ended. Sign in again to save this.';

export const outbox = defineOutbox<QueuedVehicleEdit, Vehicle>({
	kind: 'vehicles',
	syncedEvent: 'vehiclessynced',
	send: (row, owner) =>
		vehicleApi.updateVehicle(
			row.vehicleId,
			{ ...row.payload, expectedUpdatedAt: row.expectedUpdatedAt },
			queuedFor(owner)
		),
	settle,
	dropsWith: (refused, row, outcome) =>
		unavailable(outcome) &&
		row.vehicleId === refused.vehicleId &&
		row.expectedUpdatedAt === refused.expectedUpdatedAt,
	moveToVersion: (row, sent) =>
		row.vehicleId === sent.id
			? { ...row, expectedUpdatedAt: sent.updatedAt, base: pick(sent, Object.keys(row.payload)) }
			: row,
	onSaved: saved => appStore.updateVehicle(saved.id, saved),
	announceRefusal: (row, { error, gone }) => announceRefusal(row, error, gone)
});

export const loadQueuedVehicleEdits = outbox.load;
export const clearQueuedVehicleEdits = outbox.clear;
export const forgetQueuedVehicleEdit = outbox.forget;
export const sendVehicleEdits = outbox.send;

function pick(vehicle: Vehicle, keys: string[]): Base {
	const stored: Base = { ...vehicle };
	return Object.fromEntries(keys.map(key => [key, stored[key] ?? null]));
}

function sameValue(key: string, a: unknown, b: unknown): boolean {
	if (key === 'purchaseDate' && a && b) {
		return new Date(a as string).getTime() === new Date(b as string).getTime();
	}
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function queueVehicleEdit(
	owner: string | undefined,
	change: Omit<QueuedVehicleEdit, 'clientId' | 'base'> & { seen?: Vehicle }
): Promise<boolean | string> {
	if (!owner) return SIGNED_OUT;
	const { seen, ...rest } = change;
	try {
		await outbox.update(owner, rows => {
			const earlier = rows.find(row => row.vehicleId === rest.vehicleId);
			const base = seen ? pick(seen, Object.keys(rest.payload)) : undefined;
			return [
				...rows.filter(row => row !== earlier),
				{
					...rest,
					clientId: crypto.randomUUID(),
					expectedUpdatedAt: earlier ? earlier.expectedUpdatedAt : rest.expectedUpdatedAt,
					base: earlier ? earlier.base && { ...base, ...earlier.base } : base,
					payload: { ...earlier?.payload, ...rest.payload }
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

const isGone = (error: unknown) => error instanceof ApiError && error.statusCode === 404;
const isChanged = (error: unknown) => error instanceof ApiError && error.code === 'VEHICLE_CHANGED';
const unavailable = ({ error, gone }: { error: unknown; gone: boolean }) =>
	gone || isChanged(error) || (error instanceof ApiError && error.statusCode === 403);

async function settle(
	row: QueuedVehicleEdit,
	error: unknown
): Promise<Settled<QueuedVehicleEdit, Vehicle>> {
	const refused = { kind: 'refused', error, gone: false } as const;
	if (isGone(error)) return { ...refused, gone: true };
	if (!isChanged(error)) return refused;
	const current = await vehicleApi.getVehicle(row.vehicleId, { fresh: true }).catch(lookup => {
		if (isGone(lookup)) return null;
		throw lookup;
	});
	if (!current) return { ...refused, gone: true };
	const now = pick(current, Object.keys(row.payload));
	if (landed(row, now)) return { kind: 'sent', saved: current };
	if (!untouched(row, now)) return refused;
	return { kind: 'retry', row: { ...row, expectedUpdatedAt: current.updatedAt, base: now } };
}

function landed(row: QueuedVehicleEdit, now: Base): boolean {
	return Object.entries(row.payload).every(
		([key, value]) =>
			(row.base && key in row.base && sameValue(key, value, row.base[key])) ||
			sameValue(key, value, now[key])
	);
}

function untouched(row: QueuedVehicleEdit, now: Base): boolean {
	const { base } = row;
	if (!base) return false;
	return Object.keys(row.payload).every(key => key in base && sameValue(key, base[key], now[key]));
}

function announceRefusal(row: QueuedVehicleEdit, error: unknown, gone: boolean): void {
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message: `Your changes to ${row.name} weren't saved`,
		description: gone
			? "It was deleted, or you can't open it any more."
			: isChanged(error)
				? 'It was changed on another device. Open it to check it, then try again.'
				: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY
	});
}
