import {
  and,
  type Column,
  eq,
  type GetColumnData,
  gte,
  isNotNull,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from 'drizzle-orm';
import { appContext } from '../../app-context';
import {
  insertionOrder,
  jsonAggregate,
  jsonRecord,
  jsonTuple,
  rawJsonValue,
} from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import {
  type CalendarFeedOptions,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicleSelectionOrder,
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

type Linked<F extends Fields> = Decoded<F> & { vehicleIds: string[] };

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
export type FeedReminder = Linked<typeof REMINDER_FIELDS>;
export type FeedTerm = Linked<typeof TERM_FIELDS>;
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
const LINKED = sql.identifier('linked');
const RANK = sql.identifier('feed_rank');

interface CarLinks {
  table: Table;
  owner: Column;
  vehicleId: Column;
  chosenOrder: Column | null;
}

const REMINDER_CARS: CarLinks = {
  table: reminderVehicles,
  owner: reminderVehicles.reminderId,
  vehicleId: reminderVehicles.vehicleId,
  chosenOrder: null,
};

const TERM_CARS: CarLinks = {
  table: insuranceTermVehicles,
  owner: insuranceTermVehicles.termId,
  vehicleId: insuranceTermVehicles.vehicleId,
  chosenOrder: insuranceTermVehicleSelectionOrder,
};

const columnOf = (from: SQLWrapper, column: Column) => sql`${from}.${sql.identifier(column.name)}`;

function linkedCars(links: CarLinks, ownerId: SQLWrapper): SQL {
  const order = [
    ...(links.chosenOrder ? [sql`${links.chosenOrder}`] : []),
    insertionOrder(links.table, links.vehicleId),
  ];
  const ranked = sql`select ${links.vehicleId}, row_number() over (order by ${sql.join(order, sql`, `)}) as ${RANK} from ${links.table} where ${eq(links.owner, ownerId)}`;
  const pair = jsonTuple([columnOf(LINKED, links.vehicleId), sql`${LINKED}.${RANK}`]);
  return sql`(select ${jsonAggregate(pair)} from (${ranked}) as ${LINKED})`;
}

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

function vehicleIdsOf(value: unknown): string[] {
  const pairs = rawJsonValue<[string, number][]>(value) ?? [];
  return [...pairs].sort((a, b) => a[1] - b[1]).map(([vehicleId]) => vehicleId);
}

function decodeLinked<F extends Fields>(
  fields: F,
  value: unknown
): (Linked<F> & { rank: number })[] {
  return (rawJsonValue<Record<string, unknown>[]>(value) ?? []).map((row) => ({
    ...decode(fields, row),
    vehicleIds: vehicleIdsOf(row.vehicleIds),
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
  const extra = {
    vehicleIds: linkedCars(REMINDER_CARS, columnOf(DUE, reminders.id)),
    rank: sql`${DUE}.${RANK}`,
  };
  return sql`(select ${rowsOf(fields, extra)} from (${due}) as ${DUE})`;
}

function termRows(userId: string, today: Date): SQL {
  return sql`(select ${rowsOf(TERM_FIELDS, { vehicleIds: linkedCars(TERM_CARS, insuranceTerms.id) })} from ${insuranceTerms} inner join ${insurancePolicies} on ${eq(insuranceTerms.policyId, insurancePolicies.id)} where ${and(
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
    reminders: inSqlIdOrder(decodeLinked(REMINDER_FIELDS, row?.reminders)),
    terms: decodeLinked(TERM_FIELDS, row?.terms),
    loans: decodeAll(LOAN_FIELDS, row?.loans),
  };
}
