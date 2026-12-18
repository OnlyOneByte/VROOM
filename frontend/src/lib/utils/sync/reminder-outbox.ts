import { reminderApi } from '#lib/services/reminder-api.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-storage.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { ReminderPayload } from '#lib/utils/reminder-form-payload.ts';
import { buildReminderPayload } from '#lib/utils/reminder-form-payload.ts';
import { draftFromReminder } from '#lib/utils/reminder-form-model.ts';
import type { ReminderWithVehicles } from '#lib/types/index.ts';
import { gotoWithQuery } from '#lib/utils/navigation.ts';
import { resolve } from '$app/paths';
import { queuedFor } from './queued-for';
import { defineOutbox, type Settled } from './outbox';

import { syncManager } from './sync-manager';

export type ReminderChanges = Partial<ReminderPayload> & { isActive?: boolean };

type Base = Record<string, unknown>;

export type QueuedReminder =
	| { kind: 'create'; clientId: string; name: string; payload: ReminderPayload }
	| {
			kind: 'update';
			clientId: string;
			reminderId: string;
			name: string;
			expectedUpdatedAt?: string;
			base?: Base;
			payload: ReminderChanges;
	  }
	| {
			kind: 'delete';
			clientId: string;
			reminderId: string;
			name: string;
			expectedUpdatedAt?: string;
			base?: Base;
			overrides?: boolean;
	  };

type NewQueuedReminder = QueuedReminder extends infer Row
	? Row extends QueuedReminder
		? Omit<Row, 'clientId' | 'base'> & { clientId?: string; seen?: ReminderWithVehicles }
		: never
	: never;

function editable(item: ReminderWithVehicles): Base {
	return {
		...buildReminderPayload(draftFromReminder(item)),
		lastServiceOdometer: item.reminder.lastServiceOdometer,
		isActive: item.reminder.isActive,
		vehicleIds: item.vehicleIds
	};
}

function comparable(item: ReminderWithVehicles): Base {
	return { ...item.reminder, ...editable(item) };
}

function sameValue(key: string, a: unknown, b: unknown): boolean {
	if (key === 'vehicleIds') return sameIds((a ?? []) as string[], (b ?? []) as string[]);
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export const outbox = defineOutbox<QueuedReminder, ReminderWithVehicles>({
	kind: 'reminders',
	syncedEvent: 'reminderssynced',
	send,
	settle,
	dropsWith: (refused, row, outcome) =>
		refused.kind !== 'create' &&
		row.kind !== 'create' &&
		row.reminderId === refused.reminderId &&
		row.expectedUpdatedAt === refused.expectedUpdatedAt &&
		dropsWith(outcome, refused, row),
	moveToVersion: (row, sent) =>
		row.kind !== 'create' && row.reminderId === sent.reminder.id
			? { ...row, expectedUpdatedAt: sent.reminder.updatedAt, base: comparable(sent) }
			: row,
	announceRefusal: (dropped, { error, gone }, owner) => {
		if (!(gone && dropped.kind === 'delete')) announceRefusal(dropped, error, gone, owner);
	}
});

export const loadQueuedReminders = outbox.load;
export const clearQueuedReminders = outbox.clear;
export const sendReminders = outbox.send;

export function forgetQueuedReminderUpdates(
	owner: string,
	reminderId: string,
	version: string
): Promise<unknown> {
	const stale = (row: QueuedReminder) =>
		row.kind === 'update' && row.reminderId === reminderId && row.expectedUpdatedAt === version;
	return outbox.update(owner, rows => (rows.some(stale) ? rows.filter(row => !stale(row)) : null));
}

export const DELETE_QUEUED =
	"This reminder will be deleted when you're back online, so it can't be changed now.";

const QUEUED_MESSAGE: Record<QueuedReminder['kind'], string> = {
	create: "Reminder saved on this device. It syncs when you're back online.",
	update: "Change saved on this device. It syncs when you're back online.",
	delete: "Reminder will be deleted when you're back online."
};

export const SIGNED_OUT = 'Your session has ended. Sign in again to save this.';

export async function queueReminder(
	owner: string | undefined,
	change: NewQueuedReminder
): Promise<boolean | string> {
	if (!owner) return SIGNED_OUT;
	let deleting = false;
	try {
		await outbox.update(owner, rows => {
			const { seen, ...rest } = change;
			const fresh = {
				...rest,
				...(seen && rest.kind !== 'create' ? { base: comparable(seen) } : {}),
				clientId: change.clientId ?? crypto.randomUUID()
			} as QueuedReminder;
			if (fresh.kind === 'create')
				return [...rows.filter(row => row.clientId !== fresh.clientId), fresh];
			const same = (row: QueuedReminder) =>
				row.kind !== 'create' && row.reminderId === fresh.reminderId;
			const earlier = rows.find(same);
			deleting = fresh.kind === 'update' && earlier?.kind === 'delete';
			if (deleting) return null;
			const merged =
				fresh.kind === 'update' && earlier?.kind === 'update'
					? { ...fresh, payload: { ...earlier.payload, ...fresh.payload } }
					: fresh;
			return [
				...rows.filter(row => !same(row)),
				{
					...merged,
					expectedUpdatedAt: earlierVersion(earlier) ?? merged.expectedUpdatedAt,
					base: earlier ? earlierBase(earlier) : merged.base
				}
			];
		});
	} catch {
		return false;
	}
	if (deleting) return DELETE_QUEUED;
	appStore.addNotification({ type: 'info', message: QUEUED_MESSAGE[change.kind] });
	syncManager.requestAutoSync();
	return true;
}

function earlierVersion(row: QueuedReminder | undefined): string | undefined {
	return row && row.kind !== 'create' ? row.expectedUpdatedAt : undefined;
}

function earlierBase(row: QueuedReminder | undefined): Base | undefined {
	return row && row.kind !== 'create' ? row.base : undefined;
}

async function send(row: QueuedReminder, owner: string): Promise<ReminderWithVehicles | undefined> {
	const as = queuedFor(owner);
	if (row.kind === 'create') {
		await reminderApi.create({ ...row.payload, clientId: row.clientId }, as);
		return;
	}
	if (row.kind === 'delete') {
		await reminderApi.delete(row.reminderId, row.expectedUpdatedAt, as);
		if (row.overrides)
			appStore.addNotification({
				type: 'info',
				message: `The reminder "${row.name}" was deleted`,
				description: 'It had been changed on another device. Deleting it removed that change too.'
			});
		return;
	}
	return reminderApi.update(
		row.reminderId,
		{ ...row.payload, expectedUpdatedAt: row.expectedUpdatedAt },
		as
	);
}

const GONE_DESCRIPTION = "It was deleted, or you can't open it any more.";

const statusOf = (error: unknown) => (error instanceof ApiError ? error.statusCode : undefined);
const isChanged = (error: unknown) =>
	error instanceof ApiError && error.code === 'REMINDER_CHANGED';
function dropsWith(
	{ error, gone }: { error: unknown; gone: boolean },
	refused: QueuedReminder,
	row: QueuedReminder
): boolean {
	if (gone) return true;
	if (isChanged(error)) return row.kind !== 'delete';
	if (statusOf(error) !== 403) return false;
	return !(
		refused.kind === 'update' &&
		row.kind === 'update' &&
		refused.payload.vehicleIds !== undefined &&
		row.payload.vehicleIds !== undefined &&
		!sameIds(row.payload.vehicleIds, refused.payload.vehicleIds ?? [])
	);
}

async function settle(
	row: QueuedReminder,
	error: unknown
): Promise<Settled<QueuedReminder, ReminderWithVehicles>> {
	const refused = { kind: 'refused', error, gone: false } as const;
	if (row.kind === 'create') return refused;
	const notFound = statusOf(error) === 404;
	if (notFound && row.kind === 'delete') return { kind: 'sent' };
	if (!notFound && !isChanged(error)) return refused;
	const current = (await reminderApi.list(undefined, { fresh: true })).find(
		item => item.reminder.id === row.reminderId
	);
	if (!current) return row.kind === 'delete' ? { kind: 'sent' } : { ...refused, gone: true };
	if (notFound) return refused;
	const now = comparable(current);
	if (row.kind === 'update' && landed(row, now)) return { kind: 'sent', saved: current };
	const keys = Object.keys(row.kind === 'update' ? row.payload : editable(current));
	const kept = untouched(row, now, keys);
	if (!kept && row.kind === 'update') return refused;
	return {
		kind: 'retry',
		row: {
			...row,
			expectedUpdatedAt: current.reminder.updatedAt,
			base: now,
			...(!kept && { overrides: true })
		}
	};
}

function landed(row: Extract<QueuedReminder, { kind: 'update' }>, now: Base): boolean {
	return Object.entries(row.payload).every(
		([key, value]) =>
			key === 'timeZone' ||
			(row.base && sameValue(key, value, row.base[key])) ||
			sameValue(key, value, now[key])
	);
}

function untouched(
	row: Exclude<QueuedReminder, { kind: 'create' }>,
	now: Base,
	keys: string[]
): boolean {
	const { base } = row;
	if (!base) return false;
	return keys.every(key => key === 'timeZone' || sameValue(key, base[key], now[key]));
}

function sameIds(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every(id => b.includes(id));
}

function announceRefusal(row: QueuedReminder, error: unknown, gone: boolean, owner: string): void {
	const changedElsewhere = isChanged(error);
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message:
			row.kind === 'create'
				? `Your reminder "${row.name}" wasn't saved`
				: row.kind === 'delete'
					? `The reminder "${row.name}" wasn't deleted`
					: `Your change to the reminder "${row.name}" wasn't saved`,
		description: gone
			? GONE_DESCRIPTION
			: changedElsewhere
				? 'It was changed on another device. Open it to check it, then try again.'
				: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY,
		...(row.kind === 'create' && {
			action: {
				label: 'Start again',
				onClick: () => {
					if (currentOfflineQueueOwner() === owner)
						void gotoWithQuery(resolve('/reminders/new'), presetFor(row.payload));
				}
			}
		})
	});
}

function presetFor(payload: ReminderPayload): Record<string, string> {
	const { name, vehicleIds, frequency, intervalValue, intervalUnit, startDate, triggerMode } =
		payload;
	const months =
		triggerMode === 'mileage'
			? null
			: frequency === 'yearly'
				? 12
				: frequency === 'monthly'
					? 1
					: frequency === 'custom' && intervalUnit === 'month'
						? intervalValue
						: null;
	const distance = triggerMode === 'time' ? null : payload.intervalMileage;
	const odometer = payload.lastServiceOdometer;
	return Object.fromEntries(
		Object.entries({
			name,
			vehicleId: vehicleIds.length === 1 ? vehicleIds[0] : null,
			everyMonths: months,
			everyDistance: odometer != null ? distance : null,
			lastOdometer: distance != null ? odometer : null,
			start: startDate?.slice(0, 10)
		})
			.filter(([, value]) => value != null && value !== '')
			.map(([key, value]) => [key, String(value)])
	);
}
