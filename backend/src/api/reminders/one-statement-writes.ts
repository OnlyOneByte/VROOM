import { and, eq, getTableColumns, notInArray, type SQL, sql } from 'drizzle-orm';
import { decodeAliased, jsonAggregate, rawAll, rawJsonValue, typedParam } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb } from '../../db/handle';
import { ownsCars } from '../../db/row-locks';
import {
  expenses,
  type NewReminder,
  odometerEntries,
  type Reminder,
  reminders,
  reminderVehicles,
} from '../../db/schema';
import { nextUpdatedAt, UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import { ownerCurrencyIs } from '../settings/repository';

export interface ReminderEdit {
  id: string;
  ownerId: string;
  fields: Partial<NewReminder>;
  vehicleIds?: string[] | undefined;
  odometerAtSave?: ServiceOdometer | undefined;
}

export interface ReminderVersion {
  seen: Date | null;
  expected?: Date | undefined;
}

export interface CheckedVersion extends ReminderVersion {
  row: string;
}

export const oneStatementReminderWrites = { applies: () => dbCapabilities().oneStatement };

export function reminderRowVersion(): SQL<string | null> {
  return oneStatementReminderWrites.applies()
    ? sql<string>`${reminders}.xmin::text`
    : sql<null>`null`;
}

const untouchedSince = (row: string): SQL => sql`${reminders}.xmin = ${row}::xid`;

export interface CheckedRow {
  row: string;
  currency: string;
}

export function stillAsChecked(ownerId: string, checked: CheckedRow): SQL | undefined {
  return and(untouchedSince(checked.row), ownerCurrencyIs(ownerId, checked.currency));
}

const UPDATED = sql.identifier('updated_reminder');
const GONE = sql.identifier('deleted_reminder');

const updatedColumns = sql.join(
  Object.values(getTableColumns(reminders)).map(
    (column, i) => sql`${UPDATED}.${sql.identifier(column.name)} as ${sql.raw(`u${i}`)}`
  ),
  sql`, `
);

const unchangedSince = (expected: Date | undefined): SQL | undefined =>
  expected ? eq(reminders.updatedAt, expected) : undefined;

function relinkedCars(reminderId: string, vehicleIds: readonly string[]): SQL {
  const cars = sql.join(
    vehicleIds.map((id) => sql`(${typedParam(id, 'text')})`),
    sql`, `
  );
  const stale = and(
    eq(reminderVehicles.reminderId, reminderId),
    notInArray(reminderVehicles.vehicleId, [...vehicleIds])
  );
  return sql`, unlinked as (delete from ${reminderVehicles} where ${stale} and exists (select 1 from ${UPDATED})), linked as (insert into ${reminderVehicles} (reminder_id, vehicle_id) select ${UPDATED}.id, cars.vehicle_id from ${UPDATED} cross join (values ${cars}) as cars(vehicle_id) on conflict do nothing)`;
}

export async function updateReminderIfCurrency(
  db: AppDb,
  edit: ReminderEdit,
  version: CheckedVersion,
  currency: string
): Promise<{ reminder: Reminder; vehicleIds: string[] } | null> {
  if (!oneStatementReminderWrites.applies()) return null;
  const { id, ownerId, fields, vehicleIds } = edit;
  const update = db
    .update(reminders)
    .set({
      ...fields,
      ...(edit.odometerAtSave && serviceOdometerFields(edit.odometerAtSave, ownerId)),
      updatedAt: nextUpdatedAt([version.seen]),
    })
    .where(
      and(
        eq(reminders.id, id),
        eq(reminders.userId, ownerId),
        untouchedSince(version.row),
        unchangedSince(version.expected),
        ownerCurrencyIs(ownerId, currency),
        vehicleIds && ownsCars(vehicleIds, ownerId)
      )
    )
    .returning()
    .getSQL();
  const links = vehicleIds ? relinkedCars(id, vehicleIds) : sql``;
  const storedCars = vehicleIds
    ? sql`null`
    : sql`(select ${jsonAggregate(reminderVehicles.vehicleId)} from ${reminderVehicles} where ${reminderVehicles.reminderId} = ${UPDATED}.id)`;
  const rows = await rawAll<Record<string, unknown>>(
    db,
    sql`with ${UPDATED} as (${update})${links} select ${updatedColumns}, ${storedCars} as vehicle_ids from ${UPDATED}`
  );
  const row = rows[0];
  if (!row) return null;
  return {
    reminder: decodeAliased<Reminder>(reminders, row, 'u'),
    vehicleIds: vehicleIds ?? rawJsonValue<string[]>(row.vehicle_ids) ?? [],
  };
}

const LOCKED = sql.identifier('locked_expense');

export async function deleteReminderUnlinkingExpenses(
  db: AppDb,
  id: string,
  ownerId: string,
  version: { row: string; expected?: Date | undefined }
): Promise<boolean> {
  if (!oneStatementReminderWrites.applies()) return false;
  const materialized = and(
    eq(expenses.sourceType, 'reminder'),
    eq(expenses.sourceId, id),
    eq(expenses.userId, ownerId)
  );
  const lock = sql`select ${expenses.id} as id, ${expenses.updatedAt} as updated_at from ${expenses} where ${materialized} for update`;
  const remove = db
    .delete(reminders)
    .where(
      and(
        eq(reminders.id, id),
        eq(reminders.userId, ownerId),
        untouchedSince(version.row),
        unchangedSince(version.expected),
        sql`(select count(*) from ${LOCKED}) >= 0`
      )
    )
    .returning({ id: reminders.id })
    .getSQL();
  const latest = sql`(select max(updated_at) from ${LOCKED})`;
  const clear = db
    .update(expenses)
    .set({
      sourceType: null,
      sourceId: null,
      updatedAt: sql`greatest(${sql.param(new Date(), expenses.updatedAt)}, coalesce(${latest}, 0) + ${UPDATED_AT_STEP_MS / 1000})`,
    })
    .where(
      and(sql`${expenses.id} in (select id from ${LOCKED})`, sql`exists (select 1 from ${GONE})`)
    )
    .getSQL();
  const rows = await rawAll<{ id: string }>(
    db,
    sql`with ${LOCKED} as (${lock}), ${GONE} as (${remove}), cleared as (${clear}) select id from ${GONE}`
  );
  return rows.length > 0;
}

export interface ServiceOdometer {
  vehicleId: string | undefined;
  fallback: number;
  interval: number;
}

function readingAtService(reading: ServiceOdometer, ownerId: string): SQL {
  const fallback = typedParam(reading.fallback, 'bigint');
  if (!reading.vehicleId) return fallback;
  const scope = sql`vehicle_id = ${reading.vehicleId} AND user_id = ${ownerId}`;
  return sql`coalesce((SELECT MAX(odometer) FROM (
    SELECT mileage AS odometer FROM ${expenses} WHERE ${scope} AND mileage IS NOT NULL
    UNION ALL
    SELECT odometer FROM ${odometerEntries} WHERE ${scope}
  ) AS readings), ${fallback})`;
}

export function serviceOdometerFields(
  reading: ServiceOdometer,
  ownerId: string
): { lastServiceOdometer: SQL; nextDueOdometer: SQL } {
  const lastServiceOdometer = readingAtService(reading, ownerId);
  return {
    lastServiceOdometer,
    nextDueOdometer: sql`${lastServiceOdometer} + ${typedParam(reading.interval, 'bigint')}`,
  };
}
