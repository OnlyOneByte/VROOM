import type { Reminder } from '#lib/types/reminder.ts';
import { capitalize, toDateInputValue } from './formatters';

const dayFormats = new Map<string, Intl.DateTimeFormat>();

function calendarDay(ms: number, timeZone: string | undefined): string {
	const key = timeZone ?? '';
	let format = dayFormats.get(key);
	if (!format) {
		format = new Intl.DateTimeFormat('en-CA', {
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			...(timeZone ? { timeZone } : {})
		});
		dayFormats.set(key, format);
	}
	return format.format(ms);
}

export function reminderTimeZone(): string | undefined {
	try {
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		return typeof zone === 'string' && zone !== '' ? zone : undefined;
	} catch {
		return undefined;
	}
}

export function reminderToday(now: number = Date.now()): string {
	try {
		return calendarDay(now, reminderTimeZone());
	} catch {
		return toDateInputValue(new Date(now));
	}
}

export function isReminderTimeDue(
	reminder: Reminder,
	now: number = Date.now(),
	timeZone?: string
): boolean {
	if (reminder.nextDueDate === null) return false;
	return (
		calendarDay(new Date(reminder.nextDueDate).getTime(), timeZone) <= calendarDay(now, timeZone)
	);
}

export function isMileageTracking(reminder: Reminder): boolean {
	return reminder.triggerMode === 'mileage' || reminder.triggerMode === 'both';
}

export function soonDistance(distanceLabel: string): number {
	return distanceLabel === 'km' ? 1600 : 1000;
}

export function shouldTriggerRecurringExpenses(opts: {
	isAuthed: boolean;
	isOnline: boolean;
	lastRunMs: number | null;
	now?: number;
}): boolean {
	if (!opts.isAuthed || !opts.isOnline) return false;
	const now = opts.now ?? Date.now();
	if (opts.lastRunMs === null) return true;
	const a = new Date(opts.lastRunMs);
	const b = new Date(now);
	const sameLocalDay =
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate();
	return !sameLocalDay;
}

export const RECURRING_TRIGGER_TS_KEY = 'vroom_recurring_last_trigger';

export function recurringTriggerKey(userId: string): string {
	return `${RECURRING_TRIGGER_TS_KEY}:${userId}`;
}

export async function maybeTriggerRecurringExpenses(opts: {
	isAuthed: boolean;
	isOnline: boolean;
	isBrowser: boolean;
	userId: string;
	trigger: () => Promise<unknown>;
	now?: number;
}): Promise<boolean> {
	if (!opts.isBrowser) return false;
	const now = opts.now ?? Date.now();
	const key = recurringTriggerKey(opts.userId);
	const stored = localStorage.getItem(key);
	const lastRunMs = stored ? Number(stored) : null;
	const gate = shouldTriggerRecurringExpenses({
		isAuthed: opts.isAuthed,
		isOnline: opts.isOnline,
		lastRunMs: lastRunMs !== null && Number.isFinite(lastRunMs) ? lastRunMs : null,
		now
	});
	if (!gate) return false;
	try {
		await opts.trigger();
		localStorage.setItem(key, String(now));
		return true;
	} catch {
		return false;
	}
}

export function hasTimeAxis(reminder: Reminder): boolean {
	return reminder.triggerMode === 'time' || reminder.triggerMode === 'both';
}

export function frequencyLabel(reminder: Reminder): string | null {
	if (!hasTimeAxis(reminder)) return null;
	const { frequency, intervalValue, intervalUnit } = reminder;
	if (frequency === 'custom' && intervalValue && intervalUnit) {
		return `Every ${intervalValue} ${intervalUnit}${intervalValue > 1 ? 's' : ''}`;
	}
	return capitalize(frequency);
}
