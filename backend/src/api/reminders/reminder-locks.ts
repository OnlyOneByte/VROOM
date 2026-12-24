import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  jsonAggregate,
  rawAll,
  rawJsonValue,
  sqlTrue,
  typedParam,
} from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAll, rowLock, vehicleLocks } from '../../db/row-locks';
import {
  expenses,
  type NewReminder,
  odometerEntries,
  type Reminder,
  reminders,
  reminderVehicles,
  userPreferences,
} from '../../db/schema';
import type { SnapshotRow } from '../../permissions/grants';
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
  scopeHeld: boolean;
}

export interface ReminderLockPlan {
  id: string;
  cars: readonly string[];
  currencyOwner: string | undefined;
  withCurrency: boolean;
  grants: SQL;
}

export interface LockedRows {
  reminder: Reminder;
  vehicleIds: string[];
  currency: string | null;
  grantRows: SnapshotRow[];
}

const CARS_PER_STATEMENT = 100;

export function inChunks<T>(items: readonly T[], size = CARS_PER_STATEMENT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

const LINKS = sql.identifier('locked_links');

const reminderRow = (id: string): SQL =>
  sql`select 1 from ${reminders} where ${eq(reminders.id, id)}`;

const preferencesRow = (userId: string): SQL =>
  sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}`;

function lockTargetsInOrder(plan: ReminderLockPlan): LockTarget[] {
  const currency: LockTarget[] = plan.currencyOwner
    ? [{ strength: 'key share', rows: preferencesRow(plan.currencyOwner) }]
    : [];
  return [
    ...currency,
    ...vehicleLocks(plan.cars),
    { strength: 'update', rows: reminderRow(plan.id) },
  ];
}

async function lockInOrder(db: AppHandle, plan: ReminderLockPlan): Promise<void> {
  for (const chunk of inChunks(lockTargetsInOrder(plan))) await lockAll(db, chunk);
}

const plainOwnerCurrency = sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${reminders.userId}), ${DEFAULT_CURRENCY})`;

function lockedRowsQuery(plan: ReminderLockPlan): SQL {
  const linked = sql`(select ${jsonAggregate(reminderVehicles.vehicleId)} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, plan.id)})`;
  const currency = plan.withCurrency ? plainOwnerCurrency : sql`null`;
  const heldLinks =
    plan.cars.length > 0 ? sql`, (select count(*) from ${LINKS}) as locked_links` : sql``;
  const columns = sql`${aliasedColumns(reminders, 'r')}, ${linked} as vehicle_ids, ${currency} as currency${heldLinks}, snap.*`;
  const grants = sql`left join (${plan.grants}) snap on ${sqlTrue()}`;
  const select = sql`select ${columns} from ${reminders} ${grants} where ${eq(reminders.id, plan.id)} order by snap.k, snap.a, snap.b, snap.c`;
  if (plan.cars.length === 0) return select;
  const ofLockedCars = and(
    eq(reminderVehicles.reminderId, plan.id),
    inArray(reminderVehicles.vehicleId, [...plan.cars])
  );
  return sql`with ${LINKS} as (select 1 from ${reminderVehicles} where ${ofLockedCars}${rowLock('update')}) ${select}`;
}

export async function lockReminder(
  db: AppHandle,
  plan: ReminderLockPlan
): Promise<LockedRows | null> {
  await lockInOrder(db, plan);
  const rows = await rawAll<Record<string, unknown>>(db, lockedRowsQuery(plan));
  const [first] = rows;
  if (!first) return null;
  return {
    reminder: decodeAliased<Reminder>(reminders, first, 'r'),
    vehicleIds: rawJsonValue<string[]>(first.vehicle_ids) ?? [],
    currency: first.currency == null ? null : String(first.currency),
    grantRows: rows.filter((row) => row.k != null) as unknown as SnapshotRow[],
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
