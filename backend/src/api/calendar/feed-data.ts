import {
  and,
  type Column,
  eq,
  type GetColumnData,
  gte,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import { jsonAggregate, jsonRecord, rawAll, rawJsonValue } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import {
  type CalendarFeedOptions,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  reminderVehicles,
  userPreferences,
  users,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { notPausedByArchive } from '../reminders/repository';

type Fields = Record<string, Column>;

type Decoded<F extends Fields> = { [K in keyof F]: GetColumnData<F[K]> };

const CAR_FIELDS = {
  id: vehicles.id,
  nickname: vehicles.nickname,
  make: vehicles.make,
  model: vehicles.model,
  archivedAt: vehicles.archivedAt,
};

const REMINDER_FIELDS = {
  id: reminders.id,
  name: reminders.name,
  type: reminders.type,
  triggerMode: reminders.triggerMode,
  frequency: reminders.frequency,
  intervalValue: reminders.intervalValue,
  intervalUnit: reminders.intervalUnit,
  startDate: reminders.startDate,
  endDate: reminders.endDate,
  nextDueDate: reminders.nextDueDate,
  timeZone: reminders.timeZone,
  expenseAmount: reminders.expenseAmount,
  createdAt: reminders.createdAt,
};

const TERM_FIELDS = {
  id: insuranceTerms.id,
  endDate: insuranceTerms.endDate,
  totalCost: insuranceTerms.totalCost,
  company: insurancePolicies.company,
  createdAt: insuranceTerms.createdAt,
};

const LOAN_FIELDS = {
  id: vehicleFinancing.id,
  vehicleId: vehicleFinancing.vehicleId,
  financingType: vehicleFinancing.financingType,
  paymentAmount: vehicleFinancing.paymentAmount,
  startDate: vehicleFinancing.startDate,
  termMonths: vehicleFinancing.termMonths,
  paymentFrequency: vehicleFinancing.paymentFrequency,
  paymentDayOfMonth: vehicleFinancing.paymentDayOfMonth,
  endDate: vehicleFinancing.endDate,
  interestMethod: vehicleFinancing.interestMethod,
  firstPaymentDate: vehicleFinancing.firstPaymentDate,
  createdAt: vehicleFinancing.createdAt,
};

export type FeedCar = Decoded<typeof CAR_FIELDS>;
export type FeedReminder = Decoded<typeof REMINDER_FIELDS>;
export type FeedTerm = Decoded<typeof TERM_FIELDS>;
export type FeedLoan = Decoded<typeof LOAN_FIELDS>;

export interface FeedData {
  currency: string;
  cars: FeedCar[];
  reminders: FeedReminder[];
  terms: FeedTerm[];
  loans: FeedLoan[];
}

const DAY_MS = 86_400_000;

const DUE = sql.identifier('due');
const RANK = sql.identifier('feed_rank');

const columnOf = (from: SQLWrapper, column: Column) => sql`${from}.${sql.identifier(column.name)}`;

function rowsOf(fields: Record<string, SQLWrapper>, extra: Record<string, SQL> = {}): SQL {
  return jsonAggregate(jsonRecord({ ...fields, ...extra }));
}

function decode<F extends Fields>(fields: F, row: Record<string, unknown>): Decoded<F> {
  const entries = Object.entries(fields).map(([key, column]) => {
    const raw = row[key];
    return [key, raw === null || raw === undefined ? null : column.mapFromDriverValue(raw)];
  });
  return Object.fromEntries(entries) as Decoded<F>;
}

function decodeAll<F extends Fields>(fields: F, value: unknown): Decoded<F>[] {
  return (rawJsonValue<Record<string, unknown>[]>(value) ?? []).map((row) => decode(fields, row));
}

function decodeRanked<F extends Fields>(
  fields: F,
  value: unknown
): (Decoded<F> & { rank: number })[] {
  return (rawJsonValue<Record<string, unknown>[]>(value) ?? []).map((row) => ({
    ...decode(fields, row),
    rank: Number(row.rank ?? 0),
  }));
}

function inSqlIdOrder<T extends { rank: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.rank - b.rank);
}

function reminderRows(userId: string): SQL {
  const due = sql`select ${reminders}.*, row_number() over (order by ${reminders.id}) as ${RANK} from ${reminders} where ${and(
    eq(reminders.userId, userId),
    eq(reminders.isActive, true),
    isNotNull(reminders.nextDueDate),
    notPausedByArchive
  )}`;
  const fields = Object.fromEntries(
    Object.entries(REMINDER_FIELDS).map(([key, column]) => [key, columnOf(DUE, column)])
  );
  return sql`(select ${rowsOf(fields, { rank: sql`${DUE}.${RANK}` })} from (${due}) as ${DUE})`;
}

function termRows(userId: string, today: Date): SQL {
  return sql`(select ${rowsOf(TERM_FIELDS)} from ${insuranceTerms} inner join ${insurancePolicies} on ${eq(insuranceTerms.policyId, insurancePolicies.id)} where ${and(
    eq(insurancePolicies.userId, userId),
    eq(insurancePolicies.isActive, true),
    gte(insuranceTerms.endDate, new Date(today.getTime() - DAY_MS))
  )})`;
}

function loanRows(userId: string): SQL {
  return sql`(select ${rowsOf(LOAN_FIELDS)} from ${vehicleFinancing} inner join ${vehicles} on ${eq(vehicleFinancing.vehicleId, vehicles.id)} where ${and(
    eq(vehicles.userId, userId),
    eq(vehicleFinancing.isActive, true),
    isNull(vehicles.archivedAt)
  )})`;
}

const NONE = sql`null`;

export async function loadFeedData(
  userId: string,
  options: CalendarFeedOptions,
  today: Date
): Promise<FeedData> {
  const row = await appContext()
    .asyncDb.select({
      currency: sql<
        string | null
      >`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, userId)})`,
      cars: sql<unknown>`(select ${rowsOf(CAR_FIELDS)} from ${vehicles} where ${eq(vehicles.userId, userId)})`,
      reminders: sql<unknown>`${options.reminders ? reminderRows(userId) : NONE}`,
      terms: sql<unknown>`${options.insurance ? termRows(userId, today) : NONE}`,
      loans: sql<unknown>`${options.loans ? loanRows(userId) : NONE}`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return {
    currency: row?.currency ?? 'USD',
    cars: decodeAll(CAR_FIELDS, row?.cars),
    reminders: inSqlIdOrder(decodeRanked(REMINDER_FIELDS, row?.reminders)),
    terms: decodeAll(TERM_FIELDS, row?.terms),
    loans: decodeAll(LOAN_FIELDS, row?.loans),
  };
}

export interface FeedCarLinks {
  reminders: Map<string, string[]>;
  terms: Map<string, string[]>;
}

interface CarLink {
  owner: string;
  vehicleId: string;
}

const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function linkRows(table: Table, owner: Column, vehicleId: Column, ownerIds: string[]): SQL {
  if (ownerIds.length === 0) return NONE;
  const row = jsonRecord({ owner, vehicleId });
  return sql`(select ${jsonAggregate(row)} from ${table} where ${inArray(owner, ownerIds)})`;
}

function carsByOwner(value: unknown): Map<string, string[]> {
  const links = (rawJsonValue<Partial<CarLink>[]>(value) ?? []).map((row) => ({
    owner: String(row.owner ?? ''),
    vehicleId: String(row.vehicleId ?? ''),
  }));
  links.sort((a, b) => byCodeUnits(a.vehicleId, b.vehicleId));
  const byOwner = new Map<string, string[]>();
  for (const link of links) {
    byOwner.set(link.owner, [...(byOwner.get(link.owner) ?? []), link.vehicleId]);
  }
  return byOwner;
}

export async function loadFeedCarLinks(
  reminderIds: string[],
  termIds: string[]
): Promise<FeedCarLinks> {
  if (reminderIds.length === 0 && termIds.length === 0) {
    return { reminders: new Map(), terms: new Map() };
  }
  const { reminderId, vehicleId: reminderCar } = reminderVehicles;
  const { termId, vehicleId: termCar } = insuranceTermVehicles;
  const [row] = await rawAll<{ reminder_links: unknown; term_links: unknown }>(
    appContext().asyncDb,
    sql`select ${linkRows(reminderVehicles, reminderId, reminderCar, reminderIds)} as reminder_links, ${linkRows(insuranceTermVehicles, termId, termCar, termIds)} as term_links`
  );
  return { reminders: carsByOwner(row?.reminder_links), terms: carsByOwner(row?.term_links) };
}
