import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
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
import { type LockStrength, type LockTarget, lockAll, vehicleLocks } from '../../db/row-locks';
import {
  expenses,
  type NewReminder,
  odometerEntries,
  type Reminder,
  reminders,
  reminderVehicles,
  roleAssignments,
  userPreferences,
  users,
} from '../../db/schema';
import type { SnapshotRow } from '../../permissions/grants';
import type { Actor } from '../../permissions/resolve';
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
  holdsCar: (vehicleId: string) => boolean;
}

export interface ReminderRead {
  id: string;
  actorId: string;
  demoRoleId: string;
  withCurrency: boolean;
  grants: SQL | null;
}

export interface ReminderLockPlan {
  cars: readonly string[];
  ownerPreferences: { ownerId: string; strength: LockStrength };
  read: ReminderRead;
}

export interface ReminderSnapshot {
  reminder: Reminder;
  vehicleIds: string[];
  currency: string | null;
  actor: Actor;
  grantRows: SnapshotRow[];
}

const CARS_PER_STATEMENT = 100;

export function inChunks<T>(items: readonly T[], size = CARS_PER_STATEMENT): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

const reminderRow = (id: string): SQL =>
  sql`select 1 from ${reminders} where ${eq(reminders.id, id)}`;

const linkRows = (id: string): SQL =>
  sql`select 1 from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, id)}`;

const preferencesRow = (userId: string): SQL =>
  sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}`;

function lockTargetsInOrder(plan: ReminderLockPlan): LockTarget[] {
  const { ownerId, strength } = plan.ownerPreferences;
  return [
    { strength, rows: preferencesRow(ownerId) },
    ...vehicleLocks(plan.cars),
    { strength: 'update', rows: reminderRow(plan.read.id) },
    { strength: 'update', rows: linkRows(plan.read.id) },
  ];
}

const plainOwnerCurrency = sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${reminders.userId}), ${DEFAULT_CURRENCY})`;

function actorColumns({ actorId, demoRoleId }: ReminderRead): SQL {
  const enabled = sql`(select count(*) from ${users} where ${and(eq(users.id, actorId), isNull(users.disabledAt))})`;
  const demo = sql`(select count(*) from ${roleAssignments} where ${and(eq(roleAssignments.userId, actorId), isNull(roleAssignments.scopeId), eq(roleAssignments.roleId, demoRoleId))})`;
  return sql`${enabled} as actor_enabled, ${demo} as actor_demo`;
}

function reminderSnapshotQuery(read: ReminderRead): SQL {
  const linked = sql`(select ${jsonAggregate(reminderVehicles.vehicleId)} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, read.id)})`;
  const currency = read.withCurrency ? plainOwnerCurrency : sql`null`;
  const columns = sql`${aliasedColumns(reminders, 'r')}, ${linked} as vehicle_ids, ${currency} as currency, ${actorColumns(read)}`;
  const byId = eq(reminders.id, read.id);
  if (read.grants === null) return sql`select ${columns} from ${reminders} where ${byId}`;
  const grants = sql`left join (${read.grants}) snap on ${sqlTrue()}`;
  return sql`select ${columns}, snap.* from ${reminders} ${grants} where ${byId} order by snap.k, snap.a, snap.b, snap.c`;
}

export function readGrantRows(db: AppHandle, grants: SQL): Promise<SnapshotRow[]> {
  return rawAll<SnapshotRow>(db, sql`${grants} order by 1, 2, 3, 4`);
}

export async function readReminderSnapshot(
  db: AppHandle,
  read: ReminderRead
): Promise<ReminderSnapshot | null> {
  const rows = await rawAll<Record<string, unknown>>(db, reminderSnapshotQuery(read));
  const [first] = rows;
  if (!first) return null;
  return {
    reminder: decodeAliased<Reminder>(reminders, first, 'r'),
    vehicleIds: rawJsonValue<string[]>(first.vehicle_ids) ?? [],
    currency: first.currency == null ? null : String(first.currency),
    actor: {
      userId: read.actorId,
      disabled: Number(first.actor_enabled) === 0,
      demo: Number(first.actor_demo) > 0,
    },
    grantRows: rows.filter((row) => row.k != null) as unknown as SnapshotRow[],
  };
}

export async function lockReminder(
  db: AppHandle,
  plan: ReminderLockPlan
): Promise<ReminderSnapshot | null> {
  for (const chunk of inChunks(lockTargetsInOrder(plan))) await lockAll(db, chunk);
  return readReminderSnapshot(db, plan.read);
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
