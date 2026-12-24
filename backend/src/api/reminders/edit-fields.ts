import { repos } from '../../app-context';
import type { NewReminder, Reminder } from '../../db/schema';
import { ValidationError } from '../../errors';
import { calendarDayIn } from '../../utils/time-zone';
import type { ServiceOdometer } from './one-statement-writes';
import {
  endOfDayIn,
  firstDueOnOrAfter,
  nextDueAfterService,
  type ReminderSchedule,
  startOfDayIn,
} from './trigger-service';

export async function resolveMileageFields(
  data: {
    triggerMode?: string;
    intervalMileage?: number | null;
    lastServiceOdometer?: number | null;
  },
  vehicleIds: string[],
  userId: string
): Promise<{
  intervalMileage: number | null;
  lastServiceOdometer: number | null;
  nextDueOdometer: number | null;
}> {
  if (data.triggerMode !== 'mileage' && data.triggerMode !== 'both') {
    return { intervalMileage: null, lastServiceOdometer: null, nextDueOdometer: null };
  }
  const intervalMileage = data.intervalMileage ?? 0;
  const lastServiceOdometer =
    data.lastServiceOdometer ??
    (await repos().odometer.getCurrentOdometer(vehicleIds[0], userId)) ??
    0;
  return {
    intervalMileage,
    lastServiceOdometer,
    nextDueOdometer: lastServiceOdometer + intervalMileage,
  };
}

const DAY_MS = 86_400_000;
const NOON_MS = 12 * 3_600_000;

export function isSameSubmittedDay(stored: Date, submitted: Date): boolean {
  const submittedTimeOfDay = ((submitted.getTime() % DAY_MS) + DAY_MS) % DAY_MS;
  const submitterOffset = NOON_MS - submittedTimeOfDay;
  const dayOf = (d: Date) => Math.floor((d.getTime() + submitterOffset) / DAY_MS);
  return dayOf(stored) === dayOf(submitted);
}

function isUnchangedDay(
  stored: Date | null,
  submitted: Date | null | undefined,
  timeZone: string | undefined
): boolean {
  if (stored === null || submitted == null) return false;
  if (timeZone) return calendarDayIn(stored, timeZone) === calendarDayIn(submitted, timeZone);
  return isSameSubmittedDay(stored, submitted);
}

export function keepStoredDatesOnSameDay<
  T extends { startDate?: Date; endDate?: Date | null; timeZone?: string },
>(update: T, existing: Reminder): T {
  const { startDate, endDate, ...rest } = update;
  const isUnchanged = (stored: Date | null, submitted: Date | null | undefined) =>
    isUnchangedDay(stored, submitted, update.timeZone);
  return {
    ...rest,
    ...(startDate !== undefined && !isUnchanged(existing.startDate, startDate)
      ? { startDate }
      : {}),
    ...(endDate !== undefined && !isUnchanged(existing.endDate, endDate) ? { endDate } : {}),
  } as T;
}

export function scheduleZoneAfter(
  existing: Reminder,
  update: { startDate?: Date; timeZone?: string }
): { stored: string | null; merged: string | undefined } {
  const stored = update.startDate !== undefined ? (update.timeZone ?? 'UTC') : existing.timeZone;
  return { stored, merged: stored ?? undefined };
}

type MergedSchedule = ReminderSchedule & { triggerMode: string; endDate?: Date | null };

function scheduleChanged(existing: Reminder, merged: MergedSchedule): boolean {
  const customIntervalChanged =
    merged.frequency === 'custom' &&
    (merged.intervalValue !== existing.intervalValue ||
      merged.intervalUnit !== existing.intervalUnit);
  return (
    merged.startDate.getTime() !== existing.startDate.getTime() ||
    merged.frequency !== existing.frequency ||
    customIntervalChanged ||
    (merged.triggerMode === 'mileage') !== (existing.triggerMode === 'mileage')
  );
}

export function rescheduledFields(
  existing: Reminder,
  update: Partial<NewReminder>,
  merged: MergedSchedule,
  timeZone: string | undefined
): Partial<NewReminder> {
  if (merged.triggerMode === 'mileage') return {};
  const resumed = update.isActive === true && !existing.isActive;
  if (!resumed && !scheduleChanged(existing, merged)) return {};
  const now = new Date();
  const firedToday =
    existing.lastTriggeredAt !== null && existing.lastTriggeredAt >= startOfDayIn(now, timeZone);
  const floor = firedToday
    ? new Date(endOfDayIn(now, timeZone).getTime() + 1)
    : startOfDayIn(now, timeZone);
  const nextDueDate = firstDueOnOrAfter(merged, floor, timeZone);
  const ended = merged.endDate != null && nextDueDate > merged.endDate;
  if (ended && resumed) {
    throw new ValidationError('This reminder has passed its end date. Extend it to resume.');
  }
  return ended ? { nextDueDate, isActive: false } : { nextDueDate };
}

export function serviceSchedule(
  reminder: Reminder,
  timeZone: string | undefined
): { nextDueDate?: Date; ends: boolean } {
  const timed = reminder.triggerMode === 'time' || reminder.triggerMode === 'both';
  if (!timed || !reminder.nextDueDate) return { ends: false };
  const nextDue = nextDueAfterService(reminder, reminder.nextDueDate, new Date(), timeZone);
  if (reminder.endDate && nextDue > reminder.endDate) return { ends: true };
  return { nextDueDate: nextDue, ends: false };
}

export function odometerAtService(
  reminder: Reminder,
  vehicleIds: string[]
): ServiceOdometer | undefined {
  if (reminder.triggerMode !== 'mileage' && reminder.triggerMode !== 'both') return undefined;
  // Shared-vehicle odometer rows are owner-stamped, so reads must use ownerId, not the actor.
  return {
    vehicleId: vehicleIds[0],
    fallback: reminder.lastServiceOdometer ?? 0,
    interval: reminder.intervalMileage ?? 0,
  };
}

async function mileageFieldsAtSave(
  merged: {
    triggerMode?: string;
    intervalMileage?: number | null;
    lastServiceOdometer?: number | null;
  },
  vehicleIds: string[],
  ownerId: string,
  inStatement: boolean
): Promise<{ fields: Partial<NewReminder>; odometerAtSave?: ServiceOdometer }> {
  const tracksMileage = merged.triggerMode === 'mileage' || merged.triggerMode === 'both';
  if (inStatement && tracksMileage && merged.lastServiceOdometer == null) {
    const interval = merged.intervalMileage ?? 0;
    return {
      fields: { intervalMileage: interval },
      odometerAtSave: { vehicleId: vehicleIds[0], fallback: 0, interval },
    };
  }
  return { fields: await resolveMileageFields(merged, vehicleIds, ownerId) };
}

export async function mileageUpdate(
  merged: {
    triggerMode?: string;
    intervalMileage?: number | null;
    lastServiceOdometer?: number | null;
    nextDueDate?: Date | null;
    startDate: Date;
    vehicleIds: string[];
  },
  ownerId: string,
  inStatement: boolean
): Promise<{ fields: Partial<NewReminder>; odometerAtSave?: ServiceOdometer }> {
  const mileage = await mileageFieldsAtSave(merged, merged.vehicleIds, ownerId, inStatement);
  if (merged.triggerMode === 'mileage') {
    return { ...mileage, fields: { ...mileage.fields, nextDueDate: null } };
  }
  if (merged.triggerMode === 'time' || merged.triggerMode === 'both') {
    const nextDueDate = merged.nextDueDate ?? merged.startDate;
    return { ...mileage, fields: { ...mileage.fields, nextDueDate } };
  }
  return mileage;
}
