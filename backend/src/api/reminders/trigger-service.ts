import { createId } from '@paralleldrive/cuid2';
import { and, inArray, isNotNull } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { AsyncHandle } from '../../db/async-sqlite';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import type { Expense, Reminder, ReminderNotification } from '../../db/schema';
import { expenses, reminderNotifications, vehicles } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { ValidationError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES, type DistanceUnit, parseUnitPreferences } from '../../types';
import { logger } from '../../utils/logger';
import { isValidTimeZone, zonedDayWindow, zonedParts, zoneOffsetMs } from '../../utils/time-zone';
import { DISTANCE_UNIT_SHORT_LABELS } from '../../utils/unit-conversions';
import { expenseSplitService } from '../expenses/split-service';
import { type PushDelivery, type PushPayload, queuePushes } from '../push/push-service';
import { memberRecipients, type RecipientsOf, recipientsFromRows } from './recipients';
import type { ClaimExpectation, ReminderWithVehicles } from './repository';

export interface TriggerResult {
  createdExpenses: Expense[];
  notifications: ReminderNotification[];
  skipped: Array<{ reminderId: string; reason: string; message?: string }>;
}

const SKIP_ERROR_MESSAGE = 'This reminder could not be processed. Try again later.';

function pushSkipError(
  result: TriggerResult,
  reminderId: string,
  reason: string,
  error: unknown
): void {
  logger.error('Reminder trigger skipped a reminder after an error', {
    reminderId,
    reason,
    error: error instanceof Error ? error.message : String(error),
  });
  result.skipped.push({
    reminderId,
    reason,
    message: error instanceof ValidationError ? error.message : SKIP_ERROR_MESSAGE,
  });
}

function pushReminderSkipError(result: TriggerResult, reminderId: string, error: unknown): void {
  pushSkipError(result, reminderId, 'error', error);
}

function pushConcurrentTriggerSkip(result: TriggerResult, reminderId: string): void {
  result.skipped.push({ reminderId, reason: 'concurrent_trigger' });
}

function payloadFromReminder(
  reminder: Reminder,
  notification: Pick<ReminderNotification, 'dueOdometer'>,
  distanceUnit: DistanceUnit,
  periodsDue = 1
): PushPayload {
  const base = { title: `${reminder.name} due`, tag: reminder.id, url: '/reminders' };
  if (notification.dueOdometer === null) {
    const body =
      periodsDue > 1
        ? `This reminder is now due. It came due ${periodsDue} times since it last fired.`
        : 'This reminder is now due';
    return { ...base, body };
  }
  const unit = DISTANCE_UNIT_SHORT_LABELS[distanceUnit];
  return {
    ...base,
    body: `Due at ${notification.dueOdometer} ${unit}`,
    dueOdometer: notification.dueOdometer,
    distanceLabel: unit,
  };
}

function firePushForNotification(
  outbox: PushDelivery[],
  recipients: readonly string[],
  reminder: Reminder,
  notification: ReminderNotification,
  distanceUnit: DistanceUnit = DEFAULT_UNIT_PREFERENCES.distanceUnit
): void {
  const payload = payloadFromReminder(reminder, notification, distanceUnit);
  for (const userId of recipients) outbox.push({ userId, payload });
}

async function vehicleDistanceUnit(vehicleId: string): Promise<DistanceUnit> {
  const vehicle = await repos().vehicles.findById(vehicleId);
  return (
    parseUnitPreferences(vehicle?.unitPreferences)?.distanceUnit ??
    DEFAULT_UNIT_PREFERENCES.distanceUnit
  );
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  timeOfDayMs: number;
}

function wallClockOf(instant: Date, timeZone: string | undefined): WallClock {
  if (!timeZone) {
    return {
      year: instant.getFullYear(),
      month: instant.getMonth(),
      day: instant.getDate(),
      timeOfDayMs:
        ((instant.getHours() * 60 + instant.getMinutes()) * 60 + instant.getSeconds()) * 1000 +
        instant.getMilliseconds(),
    };
  }
  const p = zonedParts(instant, timeZone);
  return {
    year: p.year,
    month: p.month - 1,
    day: p.day,
    timeOfDayMs: ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 + instant.getUTCMilliseconds(),
  };
}

function fromWallClock(w: WallClock, timeZone: string | undefined): Date {
  if (!timeZone) {
    return new Date(w.year, w.month, w.day, 0, 0, 0, w.timeOfDayMs);
  }
  const wall = Date.UTC(w.year, w.month, w.day) + w.timeOfDayMs;
  const guess = wall - zoneOffsetMs(wall, timeZone);
  return new Date(wall - zoneOffsetMs(guess, timeZone));
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function addMonths(w: WallClock, months: number, anchorDay: number): WallClock {
  const total = w.year * 12 + w.month + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  return { ...w, year, month, day: Math.min(anchorDay, daysInMonth(year, month)) };
}

function advanceCustom(
  w: WallClock,
  intervalValue: number,
  intervalUnit: string,
  anchorDay: number
): WallClock {
  if (intervalValue <= 0) {
    throw new ValidationError(
      `Invalid reminder intervalValue ${intervalValue} (must be a positive integer)`
    );
  }
  switch (intervalUnit) {
    case 'day':
      return { ...w, day: w.day + intervalValue };
    case 'week':
      return { ...w, day: w.day + intervalValue * 7 };
    case 'month':
      return addMonths(w, intervalValue, anchorDay);
    case 'year':
      return addMonths(w, intervalValue * 12, anchorDay);
    default:
      throw new ValidationError(
        `Invalid reminder intervalUnit "${intervalUnit}" (expected day|week|month|year)`
      );
  }
}

export function computeNextDueDate(
  currentDueDate: Date,
  frequency: string,
  intervalValue?: number | null,
  intervalUnit?: string | null,
  anchorDay?: number,
  timeZone?: string
): Date {
  const current = wallClockOf(currentDueDate, timeZone);
  const dayTarget = anchorDay ?? current.day;
  let next: WallClock;

  switch (frequency) {
    case 'weekly':
      next = { ...current, day: current.day + 7 };
      break;
    case 'monthly':
      next = addMonths(current, 1, dayTarget);
      break;
    case 'yearly':
      next = addMonths(current, 12, dayTarget);
      break;
    case 'custom':
      next = advanceCustom(current, intervalValue ?? 1, intervalUnit ?? 'day', dayTarget);
      break;
    default:
      throw new ValidationError(
        `Invalid reminder frequency "${frequency}" (expected weekly|monthly|yearly|custom)`
      );
  }

  return fromWallClock(next, timeZone);
}

export type ReminderSchedule = Pick<
  Reminder,
  'id' | 'frequency' | 'intervalValue' | 'intervalUnit' | 'startDate'
> & { timeZone?: string | null };

export function scheduleZoneOf(
  reminder: Pick<ReminderSchedule, 'timeZone'>,
  fallback: string | undefined
): string | undefined {
  return reminder.timeZone && isValidTimeZone(reminder.timeZone) ? reminder.timeZone : fallback;
}

export function advanceReminderDueDate(
  reminder: ReminderSchedule,
  from: Date,
  timeZone?: string
): Date {
  const zone = scheduleZoneOf(reminder, timeZone);
  return computeNextDueDate(
    from,
    reminder.frequency,
    reminder.intervalValue,
    reminder.intervalUnit,
    getAnchorDay(reminder, zone),
    zone
  );
}

function advanceStrictly(reminder: ReminderSchedule, from: Date, timeZone?: string): Date {
  const next = advanceReminderDueDate(reminder, from, timeZone);
  if (next <= from) {
    throw new ValidationError(
      `Reminder ${reminder.id} did not advance (frequency "${reminder.frequency}")`
    );
  }
  return next;
}

export function firstDueOnOrAfter(
  reminder: ReminderSchedule,
  floor: Date,
  timeZone?: string
): Date {
  let due = reminder.startDate;
  while (due < floor) due = advanceStrictly(reminder, due, timeZone);
  return due;
}

export function previousDueBefore(
  reminder: ReminderSchedule,
  due: Date,
  timeZone?: string
): Date | null {
  let previous: Date | null = null;
  let candidate = reminder.startDate;
  while (candidate < due) {
    previous = candidate;
    candidate = advanceStrictly(reminder, candidate, timeZone);
  }
  return previous;
}

async function archivedAmong(vehicleIds: string[]): Promise<ReadonlySet<string>> {
  if (vehicleIds.length < 2) return new Set();
  const rows = await appContext()
    .asyncDb.select({ id: vehicles.id })
    .from(vehicles)
    .where(and(inArray(vehicles.id, vehicleIds), isNotNull(vehicles.archivedAt)));
  return new Set(rows.map((row) => row.id));
}

function splitBookingCars(
  reminder: Reminder,
  vehicleIds: string[],
  archived: ReadonlySet<string>
): string[] {
  const splitConfig = reminder.expenseSplitConfig as SplitConfig | null;
  if (reminder.type !== 'expense' || !splitConfig || vehicleIds.length === 0) return [];
  return expenseSplitService
    .computeAllocations(splitConfig, reminder.expenseAmount ?? 0)
    .map((allocation) => allocation.vehicleId)
    .filter((id) => !archived.has(id));
}

function bookingExpectation(
  reminder: Reminder,
  vehicleIds: string[],
  archived: ReadonlySet<string>
): ClaimExpectation {
  if (reminder.type !== 'expense') return { ownerId: reminder.userId };
  return {
    ownerId: reminder.userId,
    splitConfig: reminder.expenseSplitConfig ?? null,
    cars: splitBookingCars(reminder, vehicleIds, archived),
  };
}

async function createExpenseFromReminder(
  tx: AsyncHandle,
  { reminder, vehicleIds }: ReminderWithVehicles,
  dueDate: Date,
  archived: ReadonlySet<string> = new Set()
): Promise<Expense[]> {
  const splitConfig = reminder.expenseSplitConfig as SplitConfig | null;
  const amount = reminder.expenseAmount ?? 0;
  const category = reminder.expenseCategory ?? 'misc';

  if (!splitConfig) {
    const vehicleId = vehicleIds.find((id) => !archived.has(id));
    if (!vehicleId) {
      throw new ValidationError('Reminder has no linked vehicle to create an expense for');
    }
    const [expense] = await tx
      .insert(expenses)
      .values({
        id: createId(),
        vehicleId,
        userId: reminder.userId,
        category,
        tags: reminder.expenseTags ?? null,
        date: dueDate,
        description: reminder.expenseDescription ?? null,
        expenseAmount: amount,
        missedFillup: false,
        mileage: null,
        volume: null,
        fuelType: null,
        sourceType: 'reminder',
        sourceId: reminder.id,
      })
      .returning();
    if (!expense) throw new Error('Expense insert returned no row');
    return [expense];
  }

  const allocations = expenseSplitService
    .computeAllocations(splitConfig, amount)
    .filter((allocation) => !archived.has(allocation.vehicleId));
  if (allocations.length === 0) {
    throw new ValidationError('Reminder has no linked vehicle to create an expense for');
  }
  const groupId = createId();

  return expenseSplitService.createSiblings(tx, {
    groupId,
    userId: reminder.userId,
    splitMethod: splitConfig.method,
    groupTotal: allocations.reduce((sum, allocation) => sum + allocation.amount, 0),
    allocations,
    category,
    date: dueDate,
    tags: reminder.expenseTags ?? undefined,
    description: reminder.expenseDescription ?? undefined,
    sourceType: 'reminder',
    sourceId: reminder.id,
  });
}

function getAnchorDay(reminder: ReminderSchedule, timeZone: string | undefined): number {
  return wallClockOf(reminder.startDate, timeZone).day;
}

export function advanceToFirstFutureDue(
  reminder: Reminder,
  from: Date,
  timeZone: string | undefined
): Date {
  const now = new Date();
  let nextDue = advanceReminderDueDate(reminder, from, timeZone);
  while (isTimeDue(nextDue, now, timeZone)) {
    const advanced = advanceReminderDueDate(reminder, nextDue, timeZone);
    if (advanced <= nextDue) {
      throw new ValidationError(
        `Reminder ${reminder.id} did not advance (frequency "${reminder.frequency}") — aborting re-arm`
      );
    }
    nextDue = advanced;
  }
  return nextDue;
}

export function nextDueAfterService(
  reminder: Reminder,
  due: Date,
  now: Date,
  timeZone: string | undefined
): Date {
  if (isTimeDue(due, now, timeZone)) return advanceToFirstFutureDue(reminder, due, timeZone);
  const periodStart = previousDueBefore(reminder, due, timeZone);
  const alreadyAdvanced =
    periodStart !== null &&
    (!isTimeDue(periodStart, now, timeZone) ||
      (reminder.lastTriggeredAt !== null &&
        reminder.lastTriggeredAt >= startOfDayIn(periodStart, timeZone)));
  return alreadyAdvanced ? due : advanceReminderDueDate(reminder, due, timeZone);
}

export function startOfDayIn(instant: Date, timeZone: string | undefined): Date {
  return timeZone
    ? zonedDayWindow(instant, timeZone).dayStart
    : new Date(instant.getFullYear(), instant.getMonth(), instant.getDate());
}

export function endOfDayIn(now: Date, timeZone: string | undefined): Date {
  const nextDay = timeZone
    ? zonedDayWindow(now, timeZone).nextDay
    : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return new Date(nextDay.getTime() - 1);
}

export function isTimeDue(nextDue: Date, now: Date, timeZone?: string): boolean {
  return nextDue <= endOfDayIn(now, timeZone);
}

function hasReminderEndedBy(reminder: Reminder, nextDue: Date): boolean {
  return reminder.endDate != null && nextDue > reminder.endDate;
}

async function processExpensePeriod(
  reminder: Reminder,
  vehicleIds: string[],
  nextDue: Date,
  now: Date,
  timeZone: string | undefined,
  archived: ReadonlySet<string>
): Promise<{ created: Expense[]; advancedDue: Date } | null> {
  const advancedDue = advanceReminderDueDate(reminder, nextDue, timeZone);
  return appContext().asyncDb.transaction(async (tx) => {
    const claimed = await repos().reminders.claimPeriod(
      tx,
      reminder.id,
      nextDue,
      advancedDue,
      now,
      bookingExpectation(reminder, vehicleIds, archived)
    );
    if (!claimed) return null;
    await rearmMileageAfterDate(reminder, vehicleIds);
    return {
      created: await createExpenseFromReminder(
        tx,
        { reminder: claimed, vehicleIds },
        nextDue,
        archived
      ),
      advancedDue,
    };
  });
}

type NotifiedPeriods = { created: ReminderNotification[]; newPeriods: Map<string, number> };

async function processNotificationPeriods(
  reminder: Reminder,
  vehicleIds: string[],
  dues: Date[],
  finalDue: Date,
  now: Date
): Promise<NotifiedPeriods | null> {
  const [firstDue] = dues;
  if (!firstDue) return { created: [], newPeriods: new Map() };
  return appContext().asyncDb.transaction(async (tx) => {
    const expected = { ownerId: reminder.userId };
    const claimed = await repos().reminders.claimPeriod(
      tx,
      reminder.id,
      firstDue,
      finalDue,
      now,
      expected
    );
    if (!claimed) return null;
    await rearmMileageAfterDate(reminder, vehicleIds);
    const row = (userId: string, dueDate: Date) => ({
      id: createId(),
      reminderId: reminder.id,
      userId,
      dueDate,
      isRead: false,
    });
    const created = await tx
      .insert(reminderNotifications)
      .values(dues.map((due) => row(reminder.userId, due)))
      .onConflictDoNothing()
      .returning();
    created.sort((a, b) => (a.dueDate?.getTime() ?? 0) - (b.dueDate?.getTime() ?? 0));
    const recipients = await memberRecipients(tx, reminder, vehicleIds);
    const inserted =
      recipients.length > 0
        ? await tx
            .insert(reminderNotifications)
            .values(dues.flatMap((due) => recipients.map((userId) => row(userId, due))))
            .onConflictDoNothing()
            .returning({ userId: reminderNotifications.userId })
        : [];
    const newPeriods = new Map<string, number>();
    for (const { userId } of [...created, ...inserted]) {
      newPeriods.set(userId, (newPeriods.get(userId) ?? 0) + 1);
    }
    return { created, newPeriods };
  });
}

function pushNotifiedPeriods(
  outbox: PushDelivery[],
  reminder: Reminder,
  { newPeriods }: NotifiedPeriods
): void {
  const distanceUnit = DEFAULT_UNIT_PREFERENCES.distanceUnit;
  for (const [userId, periods] of newPeriods) {
    outbox.push({
      userId,
      payload: payloadFromReminder(reminder, { dueOdometer: null }, distanceUnit, periods),
    });
  }
}

function duePeriods(
  reminder: Reminder,
  firstDue: Date,
  now: Date,
  timeZone: string | undefined,
  maxCatchUp: number
): { dues: Date[]; nextDue: Date } {
  const dues: Date[] = [];
  let nextDue = firstDue;
  while (
    isTimeDue(nextDue, now, timeZone) &&
    dues.length < maxCatchUp &&
    !hasReminderEndedBy(reminder, nextDue)
  ) {
    dues.push(nextDue);
    nextDue = advanceReminderDueDate(reminder, nextDue, timeZone);
  }
  return { dues, nextDue };
}

async function bookPeriods(
  reminder: Reminder,
  vehicleIds: string[],
  dues: Date[],
  nextDue: Date,
  now: Date,
  result: TriggerResult,
  timeZone: string | undefined,
  outbox: PushDelivery[]
): Promise<boolean> {
  if (reminder.type === 'expense') {
    const archived = await archivedAmong(vehicleIds);
    for (const due of dues) {
      const period = await processExpensePeriod(reminder, vehicleIds, due, now, timeZone, archived);
      if (!period) return false;
      result.createdExpenses.push(...period.created);
    }
    return true;
  }
  const notified = await processNotificationPeriods(reminder, vehicleIds, dues, nextDue, now);
  if (!notified) return false;
  result.notifications.push(...notified.created);
  pushNotifiedPeriods(outbox, reminder, notified);
  return true;
}

function fastForwardTarget(
  reminder: Reminder,
  currentDue: Date,
  now: Date,
  timeZone: string | undefined
): Date | null {
  let nextDue = currentDue;
  while (isTimeDue(nextDue, now, timeZone)) {
    if (hasReminderEndedBy(reminder, nextDue)) return null;
    const advanced = advanceReminderDueDate(reminder, nextDue, timeZone);
    if (advanced <= nextDue) {
      throw new ValidationError(
        `Reminder ${reminder.id} did not advance (frequency "${reminder.frequency}") — aborting fast-forward`
      );
    }
    nextDue = advanced;
  }
  return hasReminderEndedBy(reminder, nextDue) ? null : nextDue;
}

async function fastForwardPastNow(
  reminder: Reminder,
  currentDue: Date,
  now: Date,
  timeZone: string | undefined
): Promise<void> {
  const target = fastForwardTarget(reminder, currentDue, now, timeZone);
  if (target === null) {
    await repos().reminders.deactivate(reminder.id, reminder.userId);
    return;
  }
  await repos().reminders.advanceNextDueDate(reminder.id, currentDue, target);
}

interface AfterBooking {
  nextDueDate: Date;
  active: boolean;
  catchUp: boolean;
}

function afterBooking(
  reminder: Reminder,
  dues: Date[],
  nextDue: Date,
  now: Date,
  timeZone: string | undefined,
  maxCatchUp: number
): AfterBooking {
  if (hasReminderEndedBy(reminder, nextDue)) {
    return { nextDueDate: nextDue, active: false, catchUp: false };
  }
  if (dues.length < maxCatchUp || !isTimeDue(nextDue, now, timeZone)) {
    return { nextDueDate: nextDue, active: true, catchUp: false };
  }
  const target = fastForwardTarget(reminder, nextDue, now, timeZone);
  return target === null
    ? { nextDueDate: nextDue, active: false, catchUp: true }
    : { nextDueDate: target, active: true, catchUp: true };
}

function plannedAfterBooking(
  reminder: Reminder,
  dues: Date[],
  nextDue: Date,
  now: Date,
  timeZone: string | undefined,
  maxCatchUp: number
): AfterBooking | null {
  try {
    return afterBooking(reminder, dues, nextDue, now, timeZone, maxCatchUp);
  } catch {
    return null;
  }
}

function bookableInOneStatement(reminder: Reminder, vehicleIds: string[], dues: Date[]): boolean {
  return (
    ACTIVE_DIALECT === 'pg' &&
    reminder.type !== 'expense' &&
    dues.length > 0 &&
    !(reminder.triggerMode === 'both' && vehicleIds.length === 1)
  );
}

export const oneStatementBooking = { applies: bookableInOneStatement };

async function bookNotificationsInOneStatement(
  reminder: Reminder,
  vehicleIds: string[],
  dues: Date[],
  now: Date,
  after: AfterBooking,
  recipientsOf: RecipientsOf
): Promise<NotifiedPeriods | null> {
  const [firstDue] = dues as [Date];
  const recipients = recipientsOf(reminder, vehicleIds);
  const row = (userId: string, dueDate: Date) => ({
    id: createId(),
    reminderId: reminder.id,
    userId,
    dueDate,
    isRead: false,
  });
  const booked = await repos().reminders.claimAndNotify(
    {
      id: reminder.id,
      ownerId: reminder.userId,
      due: firstDue,
      nextDueDate: after.nextDueDate,
      active: after.active,
      now,
    },
    dues.map((due) => row(reminder.userId, due)),
    dues.flatMap((due) => recipients.map((userId) => row(userId, due)))
  );
  if (!booked) return null;
  const created = booked.created.sort(
    (a, b) => (a.dueDate?.getTime() ?? 0) - (b.dueDate?.getTime() ?? 0)
  );
  const newPeriods = new Map<string, number>();
  for (const userId of [...created.map((n) => n.userId), ...booked.memberIds]) {
    newPeriods.set(userId, (newPeriods.get(userId) ?? 0) + 1);
  }
  return { created, newPeriods };
}

async function rearmAfterMileage(
  reminder: Reminder,
  odometer: number,
  timeZone: string | undefined
): Promise<void> {
  const now = new Date();
  const nextDueDate =
    reminder.nextDueDate && nextDueAfterService(reminder, reminder.nextDueDate, now, timeZone);
  if (nextDueDate && hasReminderEndedBy(reminder, nextDueDate)) {
    await repos().reminders.deactivate(reminder.id, reminder.userId);
    return;
  }
  await repos().reminders.markServiced(reminder.id, reminder.userId, {
    lastServiceOdometer: odometer,
    nextDueOdometer: odometer + (reminder.intervalMileage ?? 0),
    ...(nextDueDate ? { nextDueDate } : {}),
  });
}

async function rearmMileageAfterDate(reminder: Reminder, vehicleIds: string[]): Promise<void> {
  const [vehicleId] = vehicleIds;
  if (reminder.triggerMode !== 'both' || vehicleId === undefined || vehicleIds.length !== 1) return;
  const odometer = await repos().odometer.getCurrentOdometer(vehicleId, reminder.userId);
  if (odometer === null) return;
  await repos().reminders.rearmMileage(
    reminder.id,
    reminder.userId,
    odometer,
    odometer + (reminder.intervalMileage ?? 0)
  );
}

const DAY_MS = 86_400_000;

class ReminderTriggerService {
  async skipMissedWhileArchived(vehicleId: string, now: Date = new Date()): Promise<void> {
    const due = await repos().reminders.findDueOnlyOn(vehicleId, new Date(now.getTime() + DAY_MS));
    for (const reminder of due) {
      const timeZone = reminder.timeZone ?? undefined;
      if (reminder.nextDueDate && isTimeDue(reminder.nextDueDate, now, timeZone)) {
        await fastForwardPastNow(reminder, reminder.nextDueDate, now, timeZone);
      }
    }
  }

  async processOverdueReminders(
    userId: string,
    timeZone?: string,
    now: Date = new Date()
  ): Promise<TriggerResult> {
    const result: TriggerResult = { createdExpenses: [], notifications: [], skipped: [] };
    const outbox: PushDelivery[] = [];

    try {
      const { overdue, mileage, memberRows } = await repos().reminders.findTriggerable(
        userId,
        endOfDayIn(now, timeZone)
      );
      const recipientsOf = await recipientsFromRows(memberRows, [
        ...new Set(overdue.flatMap(({ vehicleIds }) => vehicleIds)),
      ]);
      for (const { reminder, vehicleIds } of overdue) {
        try {
          await this.processReminder(
            reminder,
            vehicleIds,
            now,
            result,
            timeZone,
            outbox,
            recipientsOf
          );
        } catch (error) {
          pushReminderSkipError(result, reminder.id, error);
        }
      }

      const dateProcessed = new Set(overdue.map(({ reminder }) => reminder.id));
      const mileageReminders = mileage.some(({ reminder }) => dateProcessed.has(reminder.id))
        ? await repos().reminders.findMileageTracking(userId)
        : mileage;
      await this.processMileageReminders(mileageReminders, result, timeZone, outbox);
    } finally {
      queuePushes(outbox);
    }

    return result;
  }

  async recheckMileageReminders(
    userId: string,
    vehicleId: string,
    timeZone?: string
  ): Promise<TriggerResult> {
    const result: TriggerResult = { createdExpenses: [], notifications: [], skipped: [] };
    let mileageReminders: ReminderWithVehicles[];
    try {
      mileageReminders = await repos().reminders.findMileageTracking(userId);
    } catch (error) {
      pushSkipError(result, 'all', 'recheck_query_failed', error);
      return result;
    }
    const outbox: PushDelivery[] = [];
    try {
      await this.processMileageReminders(
        mileageReminders.filter(({ vehicleIds }) => vehicleIds.includes(vehicleId)),
        result,
        timeZone,
        outbox
      );
    } finally {
      queuePushes(outbox);
    }
    return result;
  }

  private async processMileageReminders(
    mileageReminders: ReminderWithVehicles[],
    result: TriggerResult,
    timeZone: string | undefined,
    outbox: PushDelivery[]
  ): Promise<void> {
    const odometerByVehicle = new Map<string, Promise<number | null>>();
    const currentOdometer = (vehicleId: string, userId: string): Promise<number | null> => {
      let reading = odometerByVehicle.get(vehicleId);
      if (!reading) {
        reading = repos().odometer.getCurrentOdometer(vehicleId, userId);
        odometerByVehicle.set(vehicleId, reading);
      }
      return reading;
    };

    for (const { reminder, vehicleIds } of mileageReminders) {
      try {
        await this.processMileageReminder(
          reminder,
          vehicleIds,
          result,
          currentOdometer,
          timeZone,
          outbox
        );
      } catch (error) {
        pushReminderSkipError(result, reminder.id, error);
      }
    }
  }

  private async processMileageReminder(
    reminder: Reminder,
    vehicleIds: string[],
    result: TriggerResult,
    currentOdometer: (vehicleId: string, userId: string) => Promise<number | null>,
    timeZone: string | undefined,
    outbox: PushDelivery[]
  ): Promise<void> {
    if (reminder.nextDueOdometer === null) return;
    const [vehicleId] = vehicleIds;
    if (vehicleId === undefined || vehicleIds.length !== 1) {
      result.skipped.push({ reminderId: reminder.id, reason: 'mileage_requires_single_vehicle' });
      return;
    }

    const odometer = await currentOdometer(vehicleId, reminder.userId);
    if (odometer === null || odometer < reminder.nextDueOdometer) {
      return;
    }

    const distanceUnit = await vehicleDistanceUnit(vehicleId);
    const dueOdometer = reminder.nextDueOdometer;
    const none = { created: null, booked: [], members: [] as string[] };
    const { created, booked, members } = await appContext().asyncDb.transaction(async (tx) => {
      const expected = bookingExpectation(reminder, vehicleIds, new Set());
      if (!(await repos().reminders.stillDueAt(reminder.id, dueOdometer, expected))) {
        return none;
      }
      const claimed = await repos().reminders.createMileageNotification(
        reminder.id,
        reminder.userId,
        dueOdometer
      );
      if (!claimed) return none;
      if (reminder.triggerMode === 'both') await rearmAfterMileage(reminder, odometer, timeZone);
      const expenses =
        reminder.type === 'expense'
          ? await createExpenseFromReminder(tx, { reminder, vehicleIds }, new Date())
          : [];
      const members: string[] = [];
      for (const userId of await memberRecipients(tx, reminder, vehicleIds)) {
        if (await repos().reminders.createMileageNotification(reminder.id, userId, dueOdometer)) {
          members.push(userId);
        }
      }
      return { created: claimed, booked: expenses, members };
    });
    result.createdExpenses.push(...booked);
    if (created) {
      result.notifications.push(created);
      firePushForNotification(
        outbox,
        [reminder.userId, ...members],
        reminder,
        created,
        distanceUnit
      );
    }
  }

  private async processReminder(
    reminder: Reminder,
    vehicleIds: string[],
    now: Date,
    result: TriggerResult,
    timeZone: string | undefined,
    outbox: PushDelivery[],
    recipientsOf: RecipientsOf
  ): Promise<void> {
    if (vehicleIds.length === 0) {
      result.skipped.push({ reminderId: reminder.id, reason: 'no_vehicles' });
      return;
    }

    if (reminder.nextDueDate === null) {
      return;
    }

    const maxCatchUp = CONFIG.validation.reminder.maxCatchUpOccurrences;
    const { dues, nextDue } = duePeriods(reminder, reminder.nextDueDate, now, timeZone, maxCatchUp);

    const after = oneStatementBooking.applies(reminder, vehicleIds, dues)
      ? plannedAfterBooking(reminder, dues, nextDue, now, timeZone, maxCatchUp)
      : null;
    if (after) {
      const notified = await bookNotificationsInOneStatement(
        reminder,
        vehicleIds,
        dues,
        now,
        after,
        recipientsOf
      );
      if (!notified) {
        pushConcurrentTriggerSkip(result, reminder.id);
        return;
      }
      result.notifications.push(...notified.created);
      pushNotifiedPeriods(outbox, reminder, notified);
      if (after.catchUp) {
        result.skipped.push({ reminderId: reminder.id, reason: 'catch_up_limit_reached' });
      }
      return;
    }

    if (!(await bookPeriods(reminder, vehicleIds, dues, nextDue, now, result, timeZone, outbox))) {
      pushConcurrentTriggerSkip(result, reminder.id);
      return;
    }

    if (hasReminderEndedBy(reminder, nextDue)) {
      await repos().reminders.deactivate(reminder.id, reminder.userId);
      return;
    }

    if (dues.length >= maxCatchUp && isTimeDue(nextDue, now, timeZone)) {
      await fastForwardPastNow(reminder, nextDue, now, timeZone);
      result.skipped.push({ reminderId: reminder.id, reason: 'catch_up_limit_reached' });
    }
  }
}

export const reminderTriggerService = new ReminderTriggerService();
