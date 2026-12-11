import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-storage.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { UpdateVehicleRequest, Vehicle } from '#lib/types/index.ts';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';

export { mayQueue } from './may-queue';
import { noteQueuedVehicleEdits, syncManager, vehiclesKey } from './sync-manager';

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

async function edits(
	owner: string,
	change: (stored: QueuedVehicleEdit[]) => QueuedVehicleEdit[] | null
): Promise<QueuedVehicleEdit[]> {
	const rows = await updateOutbox<QueuedVehicleEdit>(vehiclesKey(owner), change);
	if (owner === currentOfflineQueueOwner()) noteQueuedVehicleEdits(rows.length);
	return rows;
}

export function loadQueuedVehicleEdits(owner: string): Promise<QueuedVehicleEdit[]> {
	return edits(owner, () => null).catch(() => []);
}

export async function clearQueuedVehicleEdits(owner: string): Promise<void> {
	await edits(owner, () => []).catch(() => undefined);
}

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
		await edits(owner, rows => {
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

async function forget(owner: string, clientId: string): Promise<void> {
	await edits(owner, rows => rows.filter(row => row.clientId !== clientId));
}

export const forgetQueuedVehicleEdit = forget;

async function dropRefused(
	owner: string,
	refused: QueuedVehicleEdit,
	withSiblings: boolean
): Promise<QueuedVehicleEdit> {
	const sibling = (row: QueuedVehicleEdit) =>
		withSiblings &&
		row.vehicleId === refused.vehicleId &&
		row.expectedUpdatedAt === refused.expectedUpdatedAt;
	let latest = refused;
	await edits(owner, rows => {
		latest = rows.filter(sibling).at(-1) ?? refused;
		return rows.filter(row => row.clientId !== refused.clientId && !sibling(row));
	});
	return latest;
}

async function moveToVersion(owner: string, sent: Vehicle): Promise<void> {
	await edits(owner, rows =>
		rows.map(row =>
			row.vehicleId === sent.id
				? {
						...row,
						expectedUpdatedAt: sent.updatedAt,
						base: pick(sent, Object.keys(row.payload))
					}
				: row
		)
	);
}

type Outcome =
	| { kind: 'sent'; saved: Vehicle }
	| { kind: 'refused'; error: unknown; gone: boolean }
	| { kind: 'retry'; row: QueuedVehicleEdit }
	| { kind: 'stop' };

export async function sendVehicleEdits(): Promise<boolean> {
	const owner = currentOfflineQueueOwner();
	if (!owner) return true;
	const switched = () => currentOfflineQueueOwner() !== owner;
	let sent = false;
	try {
		return await sendEach(owner, switched, () => (sent = true));
	} finally {
		if (sent && !switched()) window.dispatchEvent(new Event('vehiclessynced'));
	}
}

async function sendEach(
	owner: string,
	switched: () => boolean,
	onSent: () => void
): Promise<boolean> {
	const tried = new Set<string>();
	for (;;) {
		if (switched()) return true;
		const row = (await loadQueuedVehicleEdits(owner)).find(item => !tried.has(item.clientId));
		if (!row) return true;
		tried.add(row.clientId);
		const outcome = await deliver(row, owner, switched);
		if (outcome.kind === 'stop') return switched();
		if (outcome.kind === 'refused') {
			const dropped = await dropRefused(owner, row, unavailable(outcome));
			announceRefusal(dropped, outcome.error, outcome.gone);
			continue;
		}
		onSent();
		if (!switched()) appStore.updateVehicle(outcome.saved.id, outcome.saved);
		await forget(owner, row.clientId);
		await moveToVersion(owner, outcome.saved);
	}
}

async function deliver(
	queued: QueuedVehicleEdit,
	owner: string,
	switched: () => boolean
): Promise<Exclude<Outcome, { kind: 'retry' }>> {
	let row = queued;
	for (let attempt = 0; ; attempt++) {
		try {
			const saved = await vehicleApi.updateVehicle(
				row.vehicleId,
				{ ...row.payload, expectedUpdatedAt: row.expectedUpdatedAt },
				queuedFor(owner)
			);
			return { kind: 'sent', saved };
		} catch (error) {
			if (switched() || classifySyncFailure(error) !== 'terminal') return { kind: 'stop' };
			const settled = await settle(row, error).catch((lookup: unknown) =>
				classifySyncFailure(lookup) === 'terminal'
					? ({ kind: 'refused', error: lookup, gone: false } as const)
					: ({ kind: 'stop' } as const)
			);
			if (switched()) return { kind: 'stop' };
			if (settled.kind !== 'retry') return settled;
			if (attempt > 0) return { kind: 'refused', error, gone: false };
			row = settled.row;
		}
	}
}

const isGone = (error: unknown) => error instanceof ApiError && error.statusCode === 404;
const isChanged = (error: unknown) => error instanceof ApiError && error.code === 'VEHICLE_CHANGED';
const unavailable = ({ error, gone }: { error: unknown; gone: boolean }) =>
	gone || isChanged(error) || (error instanceof ApiError && error.statusCode === 403);

async function settle(row: QueuedVehicleEdit, error: unknown): Promise<Outcome> {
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
