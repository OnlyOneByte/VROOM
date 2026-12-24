import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  jsonAggregate,
  rawAll,
  rawJsonValue,
  typedParam,
} from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { lockAll, lockVehicles, ownerCurrency, rowLock, vehicleLocks } from '../../db/row-locks';
import {
  expenses,
  type NewReminder,
  odometerEntries,
  type Reminder,
  reminders,
  reminderVehicles,
} from '../../db/schema';
import { DEFAULT_CURRENCY } from '../settings/repository';

export interface ReminderEdit {
  id: string;
  ownerId: string;
  fields: Partial<NewReminder>;
  vehicleIds?: string[] | undefined;
  storedVehicleIds?: string[] | undefined;
  odometerAtSave?: ServiceOdometer | undefined;
}

export interface ReminderVersion {
  seen: Date | null;
  expected?: Date | undefined;
}

export interface LockedReminder {
  reminder: Reminder;
  vehicleIds: string[];
  currency: string | null;
}

export const CARS_PER_STATEMENT = 100;

export function inChunks<T>(items: readonly T[], size = CARS_PER_STATEMENT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

const LINKS = sql.identifier('locked_links');

const reminderRow = (id: string): SQL =>
  sql`select 1 from ${reminders} where ${eq(reminders.id, id)}`;

async function lockCarsThenReminder(db: AppHandle, id: string, cars: string[]): Promise<void> {
  const chunks = inChunks(cars);
  const lastChunk = chunks.pop() ?? [];
  for (const chunk of chunks) await lockVehicles(db, chunk);
  await lockAll(db, [...vehicleLocks(lastChunk), { strength: 'update', rows: reminderRow(id) }]);
}

function lockedReminderQuery(id: string, cars: readonly string[], withCurrency: boolean): SQL {
  const linked = sql`(select ${jsonAggregate(reminderVehicles.vehicleId)} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, id)})`;
  const currency = withCurrency ? ownerCurrency(reminders.userId, DEFAULT_CURRENCY) : sql`null`;
  const columns = sql`${aliasedColumns(reminders, 'r')}, ${linked} as vehicle_ids, ${currency} as currency`;
  const where = eq(reminders.id, id);
  if (!dbCapabilities().rowLocks || cars.length === 0) {
    return sql`select ${columns} from ${reminders} where ${where}`;
  }
  const lockedCars = and(
    eq(reminderVehicles.reminderId, id),
    inArray(reminderVehicles.vehicleId, [...cars])
  );
  const links = sql`${LINKS} as (select 1 from ${reminderVehicles} where ${lockedCars}${rowLock('update')})`;
  return sql`with ${links} select ${columns}, (select count(*) from ${LINKS}) as locked_links from ${reminders} where ${where}`;
}

export async function lockReminder(
  db: AppHandle,
  id: string,
  cars: readonly string[],
  withCurrency: boolean
): Promise<LockedReminder | null> {
  const sorted = [...new Set(cars)].sort();
  if (dbCapabilities().rowLocks) await lockCarsThenReminder(db, id, sorted);
  const [row] = await rawAll<Record<string, unknown>>(
    db,
    lockedReminderQuery(id, sorted, withCurrency)
  );
  if (!row) return null;
  return {
    reminder: decodeAliased<Reminder>(reminders, row, 'r'),
    vehicleIds: rawJsonValue<string[]>(row.vehicle_ids) ?? [],
    currency: row.currency == null ? null : String(row.currency),
  };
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
