// Dev's feed-events.ts, ics.ts and GET /feed/:file handler, copied verbatim from git at 06bf0234a58105cdb7afa10ad1433b0e5da01008.
import { and, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import { firstRow } from '../../../../db/first-row';
import {
  type CalendarFeedOptions,
  calendarFeeds,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  type Reminder,
  reminders,
  reminderVehicles,
  userPreferences,
  users,
  vehicleFinancing,
  vehicles,
} from '../../../../db/schema';
import { NotFoundError } from '../../../../errors';
import { rateLimiter } from '../../../../middleware';
import { getClientRateKey } from '../../../../utils/client-ip';
import { formatMoneyIn, localeOrDefault } from '../../../../utils/money';
import { calendarDayIn, isValidTimeZone } from '../../../../utils/time-zone';
import { notPausedByArchive } from '../../../reminders/repository';
import {
  advanceReminderDueDate,
  computeNextDueDate,
  scheduleZoneOf,
} from '../../../reminders/trigger-service';

const HORIZON_DAYS = 365;
const DAY_MS = 86_400_000;
const MAX_OCCURRENCES_PER_REMINDER = 60;
const MAX_SKIPPED_PAST_OCCURRENCES = 600;
const MAX_SCHEDULE_STEPS_PER_FEED = 10_000;

interface FeedContext {
  userId: string;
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

async function vehiclesByReminder(ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  const rows = await appContext()
    .asyncDb.select()
    .from(reminderVehicles)
    .where(inArray(reminderVehicles.reminderId, ids));
  for (const row of rows)
    map.set(row.reminderId, [...(map.get(row.reminderId) ?? []), row.vehicleId]);
  return map;
}

async function reminderEvents(ctx: FeedContext): Promise<CalendarEvent[]> {
  const rows = await appContext()
    .asyncDb.select()
    .from(reminders)
    .where(
      and(
        eq(reminders.userId, ctx.userId),
        eq(reminders.isActive, true),
        isNotNull(reminders.nextDueDate),
        notPausedByArchive
      )
    )
    .orderBy(reminders.id);
  const lastDay = isoDay(ctx.horizon);
  const due = rows.filter(
    (r) => r.triggerMode !== 'mileage' && r.nextDueDate && ctx.day(r.nextDueDate) < lastDay
  );
  const linked = await vehiclesByReminder(due.map((r) => r.id));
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
    }));
  });
}

function nextOccurrence(reminder: Reminder, due: Date, ctx: FeedContext): Date | null {
  if (ctx.stepsLeft.count <= 0) return null;
  ctx.stepsLeft.count -= 1;
  try {
    const next = advanceReminderDueDate(reminder, due, ctx.timeZone);
    return next > due ? next : null;
  } catch {
    return null;
  }
}

function stepInDays(reminder: Reminder): number | null {
  if (reminder.frequency === 'weekly') return 7;
  if (reminder.frequency !== 'custom' || !reminder.intervalValue) return null;
  if (reminder.intervalUnit === 'day') return reminder.intervalValue;
  if (reminder.intervalUnit === 'week') return reminder.intervalValue * 7;
  return null;
}

function nearToday(reminder: Reminder, due: Date, ctx: FeedContext): Date {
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

function reminderOccurrences(reminder: Reminder, ctx: FeedContext): string[] {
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

async function insuranceEvents(ctx: FeedContext): Promise<CalendarEvent[]> {
  const rows = await appContext()
    .asyncDb.select({ term: insuranceTerms, company: insurancePolicies.company })
    .from(insuranceTerms)
    .innerJoin(insurancePolicies, eq(insuranceTerms.policyId, insurancePolicies.id))
    .where(
      and(
        eq(insurancePolicies.userId, ctx.userId),
        eq(insurancePolicies.isActive, true),
        gte(insuranceTerms.endDate, new Date(ctx.today.getTime() - DAY_MS))
      )
    )
    .then((found) => found.filter((r) => ctx.day(r.term.endDate) >= isoDay(ctx.today)));
  const termIds = rows.map((r) => r.term.id);
  const covered = new Map<string, string[]>();
  if (termIds.length > 0) {
    const links = await appContext()
      .asyncDb.select()
      .from(insuranceTermVehicles)
      .where(inArray(insuranceTermVehicles.termId, termIds));
    for (const l of links) covered.set(l.termId, [...(covered.get(l.termId) ?? []), l.vehicleId]);
  }
  const onlyArchived = (ids: string[]) => ids.length > 0 && ids.every((id) => ctx.archived.has(id));
  return rows
    .filter((r) => ctx.day(r.term.endDate) < isoDay(ctx.horizon))
    .filter((r) => !onlyArchived(covered.get(r.term.id) ?? []))
    .map(({ term, company }) => {
      const date = ctx.day(term.endDate);
      return {
        uid: `insurance-${term.id}-${date.replace(/-/g, '')}@vroom`,
        date,
        summary: withDetail(`Insurance renews: ${company}`, [
          namesFor(ctx, covered.get(term.id) ?? []),
          amountFor(ctx, term.totalCost),
        ]),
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

async function loanEvents(ctx: FeedContext): Promise<CalendarEvent[]> {
  const rows = await appContext()
    .asyncDb.select({ loan: vehicleFinancing })
    .from(vehicleFinancing)
    .innerJoin(vehicles, eq(vehicleFinancing.vehicleId, vehicles.id))
    .where(
      and(
        eq(vehicles.userId, ctx.userId),
        eq(vehicleFinancing.isActive, true),
        isNull(vehicles.archivedAt)
      )
    );
  return rows.flatMap(({ loan }) =>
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
      };
    })
  );
}

export async function buildFeedEvents(
  userId: string,
  options: CalendarFeedOptions,
  now: Date = new Date()
): Promise<CalendarEvent[]> {
  const owned = await appContext()
    .asyncDb.select({
      id: vehicles.id,
      nickname: vehicles.nickname,
      make: vehicles.make,
      model: vehicles.model,
      archivedAt: vehicles.archivedAt,
    })
    .from(vehicles)
    .where(eq(vehicles.userId, userId));
  const prefs = await appContext()
    .asyncDb.select({ currency: userPreferences.currencyUnit })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .then(firstRow);
  const currency = prefs?.currency ?? 'USD';
  const locale = localeOrDefault(options.locale);
  const timeZone = options.timeZone && isValidTimeZone(options.timeZone) ? options.timeZone : null;
  const day = (date: Date) => (timeZone ? calendarDayIn(date, timeZone) : isoDay(date));
  const today = new Date(`${day(now)}T00:00:00Z`);
  const ctx: FeedContext = {
    userId,
    options,
    timeZone: timeZone ?? 'UTC',
    stepsLeft: { count: MAX_SCHEDULE_STEPS_PER_FEED },
    vehicleNames: new Map(owned.map((v) => [v.id, v.nickname || `${v.make} ${v.model}`])),
    archived: new Set(owned.filter((v) => v.archivedAt != null).map((v) => v.id)),
    money: (minor) => formatMoneyIn(locale, minor, currency),
    day,
    today,
    horizon: new Date(today.getTime() + HORIZON_DAYS * DAY_MS),
  };
  const events = [
    ...(options.reminders ? await reminderEvents(ctx) : []),
    ...(options.insurance ? await insuranceEvents(ctx) : []),
    ...(options.loans ? await loanEvents(ctx) : []),
  ];
  return events.sort((a, b) => a.date.localeCompare(b.date) || a.uid.localeCompare(b.uid));
}

export interface CalendarEvent {
  uid: string;
  date: string;
  summary: string;
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n|\u0085|\u2028|\u2029/g, '\\n')
    .replace(/\p{Cc}/gu, ' ');
}

function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = '';
  let size = 0;
  for (const char of line) {
    const width = new TextEncoder().encode(char).length;
    const limit = parts.length === 0 ? 75 : 74;
    if (size + width > limit) {
      parts.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += width;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function compactDate(date: string): string {
  return date.replace(/-/g, '');
}

function utcStamp(now: Date): string {
  return `${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function toIcs(events: CalendarEvent[], now: Date = new Date()): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//VROOM//Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:VROOM',
  ];
  for (const event of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeText(event.uid)}`,
      `DTSTAMP:${utcStamp(now)}`,
      `DTSTART;VALUE=DATE:${compactDate(event.date)}`,
      `DTEND;VALUE=DATE:${compactDate(nextDay(event.date))}`,
      `SUMMARY:${escapeText(event.summary)}`,
      'TRANSP:TRANSPARENT',
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

const TOKEN_FILE = /^([A-Za-z0-9_-]{43})\.ics$/;

const DEFAULT_OPTIONS: CalendarFeedOptions = {
  reminders: true,
  insurance: true,
  loans: true,
  vehicleNames: false,
  amounts: false,
};

const feedRateLimiter = rateLimiter({
  ...CONFIG.rateLimit.calendar,
  keyGenerator: (c) => `calendar:${getClientRateKey(c)}`,
});

function hashFeedToken(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

async function ownerIsDisabled(userId: string): Promise<boolean> {
  const owner = await appContext()
    .asyncDb.select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return !owner || owner.disabledAt !== null;
}

export const devFeedRoutes = new Hono();

devFeedRoutes.get('/feed/:file', feedRateLimiter, async (c) => {
  const escaped = new URL(c.req.url).pathname.includes('%');
  const token = escaped ? undefined : TOKEN_FILE.exec(c.req.param('file') ?? '')?.[1];
  const feed = token
    ? await appContext()
        .asyncDb.select()
        .from(calendarFeeds)
        .where(eq(calendarFeeds.tokenHash, hashFeedToken(token)))
        .then(firstRow)
    : undefined;
  if (!feed || (await ownerIsDisabled(feed.userId))) throw new NotFoundError('Calendar feed');
  await appContext()
    .asyncDb.update(calendarFeeds)
    .set({ lastUsedAt: new Date() })
    .where(eq(calendarFeeds.id, feed.id));
  const body = toIcs(await buildFeedEvents(feed.userId, { ...DEFAULT_OPTIONS, ...feed.options }));
  return c.body(body, 200, {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Cache-Control': 'private, max-age=900',
  });
});
