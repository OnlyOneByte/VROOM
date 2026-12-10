import { reminderApi } from '#lib/services/reminder-api.ts';
import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-storage.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { ReminderPayload } from '#lib/components/reminders/reminder-form/reminder-form-payload.ts';
import { buildReminderPayload } from '#lib/components/reminders/reminder-form/reminder-form-payload.ts';
import { draftFromReminder } from '#lib/components/reminders/reminder-form/reminder-form-model.ts';
import type { ReminderWithVehicles } from '#lib/types/index.ts';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';
import { noteQueuedReminders, remindersKey, syncManager } from './sync-manager';

export type ReminderChanges = Partial<ReminderPayload> & { isActive?: boolean };

export type QueuedReminder =
	| { kind: 'create'; clientId: string; name: string; payload: ReminderPayload }
	| {
			kind: 'update';
			clientId: string;
			reminderId: string;
			name: string;
			expectedUpdatedAt?: string;
			payload: ReminderChanges;
	  }
	| {
			kind: 'delete';
			clientId: string;
			reminderId: string;
			name: string;
			expectedUpdatedAt?: string;
	  };

type NewQueuedReminder = QueuedReminder extends infer Row
	? Row extends QueuedReminder
		? Omit<Row, 'clientId'> & { clientId?: string }
		: never
	: never;

async function reminders(
	owner: string,
	change: (stored: QueuedReminder[]) => QueuedReminder[] | null
): Promise<QueuedReminder[]> {
	const rows = await updateOutbox<QueuedReminder>(remindersKey(owner), change);
	noteQueuedReminders(rows.length);
	return rows;
}

export function loadQueuedReminders(owner: string): Promise<QueuedReminder[]> {
	return reminders(owner, () => null).catch(() => []);
}

export async function clearQueuedReminders(owner: string): Promise<void> {
	await reminders(owner, () => []).catch(() => undefined);
}

export const DELETE_QUEUED =
	"This reminder will be deleted when you're back online, so it can't be changed now.";

const QUEUED_MESSAGE: Record<QueuedReminder['kind'], string> = {
	create: "Reminder saved on this device. It syncs when you're back online.",
	update: "Change saved on this device. It syncs when you're back online.",
	delete: "Reminder will be deleted when you're back online."
};

export async function queueReminder(
	owner: string,
	change: NewQueuedReminder
): Promise<boolean | string> {
	let deleting = false;
	try {
		await reminders(owner, rows => {
			const fresh = {
				...change,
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
				{ ...merged, expectedUpdatedAt: earlierVersion(earlier) ?? merged.expectedUpdatedAt }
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

async function forget(owner: string, clientId: string): Promise<void> {
	await reminders(owner, rows => rows.filter(row => row.clientId !== clientId));
}

async function moveToVersion(owner: string, reminderId: string, version: string): Promise<void> {
	await reminders(owner, rows =>
		rows.map(row =>
			row.kind !== 'create' && row.reminderId === reminderId
				? { ...row, expectedUpdatedAt: version }
				: row
		)
	);
}

const GONE = 'gone';

export async function sendReminders(): Promise<boolean> {
	const owner = currentOfflineQueueOwner();
	if (!owner) return true;
	const switched = () => currentOfflineQueueOwner() !== owner;
	for (const row of await loadQueuedReminders(owner)) {
		if (switched()) return false;
		let version: string | undefined;
		try {
			version = await send(row, owner);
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
		if (version && row.kind === 'update') await moveToVersion(owner, row.reminderId, version);
	}
	return true;
}

async function send(row: QueuedReminder, owner: string): Promise<string | undefined> {
	const as = queuedFor(owner);
	if (row.kind === 'create') {
		await reminderApi.create({ ...row.payload, clientId: row.clientId }, as);
		return;
	}
	if (row.kind === 'delete') {
		await reminderApi.delete(row.reminderId, row.expectedUpdatedAt, as);
		return;
	}
	const saved = await reminderApi.update(
		row.reminderId,
		{ ...row.payload, expectedUpdatedAt: row.expectedUpdatedAt },
		as
	);
	return saved.reminder.updatedAt;
}

const isGone = (error: unknown) => error instanceof ApiError && error.statusCode === 404;
const isChanged = (error: unknown) =>
	error instanceof ApiError && error.code === 'REMINDER_CHANGED';

async function appliedAnyway(
	row: QueuedReminder,
	error: unknown
): Promise<string | undefined | false | typeof GONE> {
	if (row.kind === 'create') return false;
	if (row.kind === 'delete') return isGone(error) ? undefined : false;
	if (isGone(error)) return GONE;
	if (!isChanged(error)) return false;
	const current = (await reminderApi.list(undefined, { fresh: true })).find(
		item => item.reminder.id === row.reminderId
	);
	if (!current) return GONE;
	return matches(row.payload, current) ? current.reminder.updatedAt : false;
}

function matches(changes: ReminderChanges, current: ReminderWithVehicles): boolean {
	const derived: Record<string, unknown> = buildReminderPayload(draftFromReminder(current));
	const stored: Record<string, unknown> = { ...current.reminder };
	return Object.entries(changes).every(([key, value]) => {
		if (key === 'timeZone') return true;
		if (key === 'vehicleIds') {
			return sameIds(value as string[], current.vehicleIds);
		}
		const server = key in derived ? derived[key] : stored[key];
		return JSON.stringify(value ?? null) === JSON.stringify(server ?? null);
	});
}

function sameIds(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every(id => b.includes(id));
}

function announceRefusal(row: QueuedReminder, error: unknown, gone: boolean): void {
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
			? 'It was deleted elsewhere.'
			: changedElsewhere
				? 'It was changed on another device. Open it to check it, then try again.'
				: userFacingErrorMessage(error),
		duration: Number.POSITIVE_INFINITY
	});
}
