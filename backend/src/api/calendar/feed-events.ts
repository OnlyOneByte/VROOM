import type { CalendarFeedOptions } from '../../db/schema';
import { formatMoneyIn, localeOrDefault } from '../../utils/money';
import { calendarDayIn, isValidTimeZone } from '../../utils/time-zone';
import {
  advanceReminderDueDate,
  computeNextDueDate,
  scheduleZoneOf,
} from '../reminders/trigger-service';
import {
  type FeedLoan,
  type FeedReminder,
  type FeedTerm,
  loadFeedCarLinks,
  loadFeedData,
} from './feed-data';
import type { CalendarEvent } from './ics';

const HORIZON_DAYS = 365;
const DAY_MS = 86_400_000;
const MAX_OCCURRENCES_PER_REMINDER = 60;
const MAX_SKIPPED_PAST_OCCURRENCES = 600;
const MAX_SCHEDULE_STEPS_PER_FEED = 10_000;

interface FeedEvent extends CalendarEvent {
  createdAt: Date | null;
  sourceId: string;
}

interface FeedContext {
  options: CalendarFeedOptions;
  timeZone: string;
  stepsLeft: { count: number };
  vehicleNames: Map<string, string>;
  archived: Set<string>;
  money: (cents: number) => string;
  day: (date: Date) => string;
  today: Date;
  horizon: Date;
}

function feedOrder(a: FeedEvent, b: FeedEvent): number {
  return (
    a.date.localeCompare(b.date) ||
    (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
    a.sourceId.localeCompare(b.sourceId) ||
    a.uid.localeCompare(b.uid)
  );
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcNoon(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

function withDetail(title: string, parts: (string | null | undefined)[]): string {
  const extra = parts.filter((p): p is string => !!p);
  return extra.length > 0 ? `${title} · ${extra.join(' · ')}` : title;
}

function namesFor(ctx: FeedContext, vehicleIds: string[]): string | null {
  if (!ctx.options.vehicleNames) return null;
  const names = vehicleIds.map((id) => ctx.vehicleNames.get(id)).filter(Boolean);
  return names.length > 0 ? names.join(', ') : null;
}

function amountFor(ctx: FeedContext, cents: number | null | undefined): string | null {
  return ctx.options.amounts && typeof cents === 'number' && cents > 0 ? ctx.money(cents) : null;
}

function dueReminders(ctx: FeedContext, rows: FeedReminder[]): FeedReminder[] {
  const lastDay = isoDay(ctx.horizon);
  return rows.filter(
    (r) => r.triggerMode !== 'mileage' && r.nextDueDate && ctx.day(r.nextDueDate) < lastDay
  );
}

function reminderEvents(
  ctx: FeedContext,
  due: FeedReminder[],
  linked: Map<string, string[]>
): FeedEvent[] {
  return due.flatMap((r) => {
    const owned = (linked.get(r.id) ?? []).filter((id) => ctx.vehicleNames.has(id));
    const summary = withDetail(`Reminder: ${r.name}`, [
      namesFor(ctx, owned),
      r.type === 'expense' ? amountFor(ctx, r.expenseAmount) : null,
    ]);
    return reminderOccurrences(r, ctx).map((date) => ({
      uid: `reminder-${r.id}-${date.replace(/-/g, '')}@vroom`,
      date,
      summary,
      createdAt: r.createdAt,
      sourceId: r.id,
    }));
  });
}

function nextOccurrence(reminder: FeedReminder, due: Date, ctx: FeedContext): Date | null {
  if (ctx.stepsLeft.count <= 0) return null;
  ctx.stepsLeft.count -= 1;
  try {
    const next = advanceReminderDueDate(reminder, due, ctx.timeZone);
    return next > due ? next : null;
  } catch {
    return null;
  }
}

function stepInDays(reminder: FeedReminder): number | null {
  if (reminder.frequency === 'weekly') return 7;
  if (reminder.frequency !== 'custom' || !reminder.intervalValue) return null;
  if (reminder.intervalUnit === 'day') return reminder.intervalValue;
  if (reminder.intervalUnit === 'week') return reminder.intervalValue * 7;
  return null;
}

function nearToday(reminder: FeedReminder, due: Date, ctx: FeedContext): Date {
  const step = stepInDays(reminder);
  const behind = step ? Math.floor((ctx.today.getTime() - due.getTime()) / DAY_MS / step) - 1 : 0;
  if (!step || behind <= 0) return due;
  try {
    const zone = scheduleZoneOf(reminder, ctx.timeZone);
    return computeNextDueDate(due, 'custom', behind * step, 'day', undefined, zone);
  } catch {
    return due;
  }
}

function reminderOccurrences(reminder: FeedReminder, ctx: FeedContext): string[] {
  const today = isoDay(ctx.today);
  const lastDay = isoDay(ctx.horizon);
  const ended = (due: Date) => reminder.endDate != null && due > reminder.endDate;
  const nextDue = reminder.nextDueDate as Date;
  if (ctx.day(nextDue) >= lastDay || ended(nextDue)) return [];
  const days = [ctx.day(nextDue)];
  let due = nextOccurrence(reminder, nextDue, ctx);
  if (due && ctx.day(due) < today) due = nearToday(reminder, due, ctx);
  let skipped = 0;
  while (due && days.length < MAX_OCCURRENCES_PER_REMINDER) {
    const day = ctx.day(due);
    if (day >= lastDay || ended(due)) break;
    if (day >= today && days.at(-1) !== day) days.push(day);
    if (day < today && ++skipped > MAX_SKIPPED_PAST_OCCURRENCES) break;
    due = nextOccurrence(reminder, due, ctx);
  }
  return days;
}

function currentTerms(ctx: FeedContext, terms: FeedTerm[]): FeedTerm[] {
  return terms.filter((term) => ctx.day(term.endDate) >= isoDay(ctx.today));
}

function insuranceEvents(
  ctx: FeedContext,
  current: FeedTerm[],
  covered: Map<string, string[]>
): FeedEvent[] {
  const onlyArchived = (ids: string[]) => ids.length > 0 && ids.every((id) => ctx.archived.has(id));
  return current
    .filter((term) => ctx.day(term.endDate) < isoDay(ctx.horizon))
    .filter((term) => !onlyArchived(covered.get(term.id) ?? []))
    .map((term) => {
      const date = ctx.day(term.endDate);
      return {
        uid: `insurance-${term.id}-${date.replace(/-/g, '')}@vroom`,
        date,
        summary: withDetail(`Insurance renews: ${term.company}`, [
          namesFor(ctx, covered.get(term.id) ?? []),
          amountFor(ctx, term.totalCost),
        ]),
        createdAt: term.createdAt,
        sourceId: term.id,
      };
    });
}

function addMonths(start: Date, months: number, day: number): Date {
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay), 12));
}

interface LoanSchedule {
  startDate: Date;
  termMonths: number;
  paymentFrequency: string;
  paymentDayOfMonth: number | null;
  endDate: Date | null;
  interestMethod?: string;
  firstPaymentDate?: Date | null;
}

function monthlyAnchor(loan: LoanSchedule): { anchor: Date; day: number } {
  const first = loan.interestMethod === 'daily_simple' ? loan.firstPaymentDate : null;
  if (first) return { anchor: addMonths(first, -1, first.getUTCDate()), day: first.getUTCDate() };
  return {
    anchor: loan.startDate,
    day: loan.paymentDayOfMonth ?? loan.startDate.getUTCDate(),
  };
}

export function paymentDates(loan: LoanSchedule, from: Date, to: Date): Date[] {
  const { anchor, day } =
    loan.paymentFrequency === 'monthly'
      ? monthlyAnchor(loan)
      : { anchor: loan.startDate, day: loan.startDate.getUTCDate() };
  const last = loan.endDate ?? addMonths(anchor, loan.termMonths, day);
  const dates: Date[] = [];
  const push = (d: Date) => {
    if (d >= from && d <= to && d <= last) dates.push(d);
  };
  if (loan.paymentFrequency === 'monthly') {
    for (let m = 1; m <= loan.termMonths; m++) push(addMonths(anchor, m, day));
  } else if (loan.paymentFrequency === 'weekly' || loan.paymentFrequency === 'bi-weekly') {
    const step = (loan.paymentFrequency === 'weekly' ? 7 : 14) * DAY_MS;
    const first = loan.startDate.getTime() + step;
    const skip = Math.max(0, Math.ceil((from.getTime() - first) / step));
    for (let t = first + skip * step; t <= Math.min(to.getTime(), last.getTime()); t += step) {
      push(new Date(t));
    }
  }
  return dates;
}

function loanEvents(ctx: FeedContext, loans: FeedLoan[]): FeedEvent[] {
  return loans.flatMap((loan) =>
    paymentDates(
      {
        ...loan,
        startDate: utcNoon(ctx.day(loan.startDate)),
        endDate: loan.endDate ? utcNoon(ctx.day(loan.endDate)) : null,
        firstPaymentDate: loan.firstPaymentDate ? utcNoon(ctx.day(loan.firstPaymentDate)) : null,
      },
      ctx.today,
      ctx.horizon
    ).map((due) => {
      const date = isoDay(due);
      const title = loan.financingType === 'lease' ? 'Lease payment' : 'Loan payment';
      return {
        uid: `loan-${loan.id}-${date.replace(/-/g, '')}@vroom`,
        date,
        summary: withDetail(title, [
          namesFor(ctx, [loan.vehicleId]),
          amountFor(ctx, loan.paymentAmount),
        ]),
        createdAt: loan.createdAt,
        sourceId: loan.id,
      };
    })
  );
}

export async function buildFeedEvents(
  userId: string,
  options: CalendarFeedOptions,
  now: Date = new Date()
): Promise<CalendarEvent[]> {
  const locale = localeOrDefault(options.locale);
  const timeZone = options.timeZone && isValidTimeZone(options.timeZone) ? options.timeZone : null;
  const day = (date: Date) => (timeZone ? calendarDayIn(date, timeZone) : isoDay(date));
  const today = new Date(`${day(now)}T00:00:00Z`);
  const { currency, cars, reminders, terms, loans } = await loadFeedData(userId, options, today);
  const ctx: FeedContext = {
    options,
    timeZone: timeZone ?? 'UTC',
    stepsLeft: { count: MAX_SCHEDULE_STEPS_PER_FEED },
    vehicleNames: new Map(cars.map((v) => [v.id, v.nickname || `${v.make} ${v.model}`])),
    archived: new Set(cars.filter((v) => v.archivedAt != null).map((v) => v.id)),
    money: (minor) => formatMoneyIn(locale, minor, currency),
    day,
    today,
    horizon: new Date(today.getTime() + HORIZON_DAYS * DAY_MS),
  };
  const due = dueReminders(ctx, reminders);
  const current = currentTerms(ctx, terms);
  const links = await loadFeedCarLinks(
    due.map((r) => r.id),
    current.map((term) => term.id)
  );
  const events = [
    ...reminderEvents(ctx, due, links.reminders),
    ...insuranceEvents(ctx, current, links.terms),
    ...loanEvents(ctx, loans),
  ];
  return events.sort(feedOrder).map(({ uid, date, summary }) => ({ uid, date, summary }));
}
