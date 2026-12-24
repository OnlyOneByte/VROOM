import { createId } from '@paralleldrive/cuid2';
import { and, count, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, nullColumns, rawAll, typedParam } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  users,
  type VehicleDriver,
  vehicleDrivers,
  vehicleShares,
  vehicles,
} from '../../db/schema';

export const DRIVER_COLORS = [
  'chart-1',
  'chart-2',
  'chart-3',
  'chart-4',
  'chart-5',
  'chart-6',
  'chart-7',
  'chart-8',
] as const;

export interface DriverView {
  id: string;
  vehicleId: string;
  userId: string | null;
  name: string;
  color: string | null;
  archived: boolean;
}

async function memberName(tx: AppHandle, userId: string): Promise<string> {
  const row = await tx
    .select({ name: users.displayName })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return row?.name || 'Driver';
}

function colorAfter(used: number): string {
  return DRIVER_COLORS[used % DRIVER_COLORS.length] ?? 'chart-1';
}

async function nextColor(db: AppHandle, vehicleId: string): Promise<string> {
  const [row] = await db
    .select({ used: count() })
    .from(vehicleDrivers)
    .where(eq(vehicleDrivers.vehicleId, vehicleId));
  return colorAfter(row?.used ?? 0);
}

export async function carShareEnabled(tx: AppHandle, vehicleId: string): Promise<boolean> {
  const row = await tx
    .select({ enabled: vehicles.carShareEnabled })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  return row?.enabled ?? false;
}

export async function listDrivers(db: AppDb, vehicleId: string): Promise<DriverView[]> {
  const rows = await db
    .select({ driver: vehicleDrivers, displayName: users.displayName })
    .from(vehicleDrivers)
    .leftJoin(users, eq(users.id, vehicleDrivers.userId))
    .where(eq(vehicleDrivers.vehicleId, vehicleId))
    .orderBy(vehicleDrivers.createdAt);
  return rows.map(({ driver, displayName }) => driverView(driver, displayName));
}

export async function findDriver(
  db: AppDb,
  vehicleId: string,
  driverId: string
): Promise<VehicleDriver | null> {
  const row = await db
    .select()
    .from(vehicleDrivers)
    .where(and(eq(vehicleDrivers.id, driverId), eq(vehicleDrivers.vehicleId, vehicleId)))
    .then(firstRow);
  return row ?? null;
}

export async function ownDriverId(
  db: AppDb,
  vehicleId: string,
  userId: string
): Promise<string | null> {
  const row = await db
    .select({ id: vehicleDrivers.id })
    .from(vehicleDrivers)
    .where(
      and(
        eq(vehicleDrivers.vehicleId, vehicleId),
        eq(vehicleDrivers.userId, userId),
        isNull(vehicleDrivers.archivedAt)
      )
    )
    .then(firstRow);
  return row?.id ?? null;
}

export interface CarShareRules {
  carShareEnabled: boolean;
  carShareRules: unknown;
  ownDriverId: string | null;
}

export async function carShareRulesFor(
  db: AppDb,
  vehicleId: string,
  userId: string
): Promise<CarShareRules | undefined> {
  const own = db
    .select({ id: vehicleDrivers.id })
    .from(vehicleDrivers)
    .where(
      and(
        eq(vehicleDrivers.vehicleId, vehicleId),
        eq(vehicleDrivers.userId, userId),
        isNull(vehicleDrivers.archivedAt)
      )
    )
    .limit(1);
  return db
    .select({
      carShareEnabled: vehicles.carShareEnabled,
      carShareRules: vehicles.carShareRules,
      ownDriverId: sql<string | null>`(${own})`,
    })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
}

export async function ensureMemberDriver(
  tx: AppHandle,
  vehicleId: string,
  userId: string
): Promise<void> {
  const existing = await tx
    .select({ id: vehicleDrivers.id })
    .from(vehicleDrivers)
    .where(and(eq(vehicleDrivers.vehicleId, vehicleId), eq(vehicleDrivers.userId, userId)))
    .then(firstRow);
  if (existing) {
    await tx
      .update(vehicleDrivers)
      .set({ archivedAt: null })
      .where(eq(vehicleDrivers.id, existing.id));
    return;
  }
  await tx.insert(vehicleDrivers).values({
    vehicleId,
    userId,
    name: await memberName(tx, userId),
    color: await nextColor(tx, vehicleId),
    createdBy: userId,
  });
}

async function ensureMemberDrivers(
  tx: AppHandle,
  vehicleId: string,
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  const drivers = await tx
    .select({ id: vehicleDrivers.id, userId: vehicleDrivers.userId })
    .from(vehicleDrivers)
    .where(eq(vehicleDrivers.vehicleId, vehicleId));
  const driverOf = new Map(drivers.flatMap((d) => (d.userId ? [[d.userId, d.id] as const] : [])));
  const existing = userIds.flatMap((userId) => {
    const id = driverOf.get(userId);
    return id ? [id] : [];
  });
  if (existing.length) {
    await tx
      .update(vehicleDrivers)
      .set({ archivedAt: null })
      .where(inArray(vehicleDrivers.id, existing));
  }
  const missing = userIds.filter((userId) => !driverOf.has(userId));
  if (missing.length === 0) return;
  const names = new Map(
    (
      await tx
        .select({ id: users.id, name: users.displayName })
        .from(users)
        .where(inArray(users.id, missing))
    ).map((row) => [row.id, row.name])
  );
  await tx.insert(vehicleDrivers).values(
    missing.map((userId, i) => ({
      vehicleId,
      userId,
      name: names.get(userId) || 'Driver',
      color: colorAfter(drivers.length + i),
      createdBy: userId,
    }))
  );
}

export async function setCarShare(
  asyncDb: AppDb,
  vehicleId: string,
  enabled: boolean
): Promise<void> {
  if (!enabled) {
    await asyncDb
      .update(vehicles)
      .set({ carShareEnabled: false, updatedAt: new Date() })
      .where(eq(vehicles.id, vehicleId));
    return;
  }
  await asyncDb.transaction(async (tx) => {
    await tx
      .update(vehicles)
      .set({ carShareEnabled: enabled, updatedAt: new Date() })
      .where(eq(vehicles.id, vehicleId));
    const owner = await tx
      .select({ userId: vehicles.userId })
      .from(vehicles)
      .where(eq(vehicles.id, vehicleId))
      .then(firstRow);
    const members = await tx
      .select({ userId: vehicleShares.sharedWithId })
      .from(vehicleShares)
      .where(and(eq(vehicleShares.vehicleId, vehicleId), eq(vehicleShares.status, 'accepted')));
    const people = [
      ...new Set(
        [owner?.userId, ...members.map((m) => m.userId)].filter((id): id is string => !!id)
      ),
    ];
    await ensureMemberDrivers(tx, vehicleId, people);
  });
}

interface CarShareRow {
  k: 'driver' | 'owner' | 'member';
  person: string | null;
  dn: string | null;
  [driverColumn: `d${number}`]: unknown;
}

function carShareRead(vehicleId: string): SQL {
  const noText = sql`cast(null as text)`;
  return sql`select 'driver' as k, ${noText} as person, ${users.displayName} as dn, ${aliasedColumns(vehicleDrivers, 'd')} from ${vehicleDrivers} left join ${users} on ${eq(users.id, vehicleDrivers.userId)} where ${eq(vehicleDrivers.vehicleId, vehicleId)}
    union all select 'owner', ${vehicles.userId}, ${users.displayName}, ${nullColumns(vehicleDrivers)} from ${vehicles} left join ${users} on ${eq(users.id, vehicles.userId)} where ${eq(vehicles.id, vehicleId)}
    union all select 'member', ${vehicleShares.sharedWithId}, ${users.displayName}, ${nullColumns(vehicleDrivers)} from ${vehicleShares} left join ${users} on ${eq(users.id, vehicleShares.sharedWithId)} where ${and(eq(vehicleShares.vehicleId, vehicleId), eq(vehicleShares.status, 'accepted'))}`;
}

export type DriverRow = Pick<
  VehicleDriver,
  'id' | 'vehicleId' | 'userId' | 'name' | 'color' | 'archivedAt'
>;

export function driverView(driver: DriverRow, displayName: string | null): DriverView {
  return {
    id: driver.id,
    vehicleId: driver.vehicleId,
    userId: driver.userId,
    name: driver.userId && displayName ? displayName : driver.name,
    color: driver.color,
    archived: driver.archivedAt !== null,
  };
}

export async function enableCarShareInTwoStatements(
  db: AppDb,
  vehicleId: string
): Promise<DriverView[] | null> {
  if (!dbCapabilities().oneStatement) return null;
  const rows = await rawAll<CarShareRow>(db, carShareRead(vehicleId));
  const drivers = rows
    .filter((row) => row.k === 'driver')
    .map((row) => ({
      driver: decodeAliased<VehicleDriver>(vehicleDrivers, row as never, 'd'),
      displayName: row.dn,
    }));
  const names = new Map(
    rows.filter((row) => row.k !== 'driver').map((row) => [row.person, row.dn])
  );
  const people = [
    ...new Set(
      ['owner', 'member'].flatMap((k) =>
        rows.flatMap((row) => (row.k === k && row.person ? [row.person] : []))
      )
    ),
  ];
  const driverOf = new Map(
    drivers.flatMap(({ driver }) => (driver.userId ? [[driver.userId, driver] as const] : []))
  );
  const revived = people.flatMap((userId) => driverOf.get(userId)?.id ?? []);
  const createdAt = new Date();
  const added = people
    .filter((userId) => !driverOf.has(userId))
    .map((userId, i) => ({
      id: createId(),
      vehicleId,
      userId,
      name: names.get(userId) || 'Driver',
      color: colorAfter(drivers.length + i),
      archivedAt: null,
      createdBy: userId,
      createdAt,
    }));
  const revive = revived.length
    ? sql`, revived as (update ${vehicleDrivers} set archived_at = null where ${inArray(vehicleDrivers.id, revived)} returning 1)`
    : sql``;
  const insert = added.length
    ? sql`, added as (${db.insert(vehicleDrivers).values(added).onConflictDoNothing().getSQL()} returning 1)`
    : sql``;
  const inserted = added.length ? sql`(select count(*) from added)` : typedParam(0, 'bigint');
  const [written] = await rawAll<{ inserted: number | string }>(
    db,
    sql`with car as (${db.update(vehicles).set({ carShareEnabled: true, updatedAt: createdAt }).where(eq(vehicles.id, vehicleId)).getSQL()} returning 1)${revive}${insert} select ${inserted} as inserted`
  );
  if (Number(written?.inserted ?? 0) !== added.length) return null;
  const reviving = new Set(revived);
  return [
    ...drivers.map(({ driver, displayName }) =>
      driverView(reviving.has(driver.id) ? { ...driver, archivedAt: null } : driver, displayName)
    ),
    ...added.map((driver) => driverView(driver, names.get(driver.userId) ?? null)),
  ].sort((a, b) => createdAtOf(a) - createdAtOf(b));

  function createdAtOf(view: DriverView): number {
    const existing = drivers.find(({ driver }) => driver.id === view.id)?.driver.createdAt;
    return (existing ?? createdAt).getTime();
  }
}

export async function addGuestDriver(
  db: AppDb,
  vehicleId: string,
  input: { name: string; color?: string },
  createdBy: string
): Promise<string> {
  const color = input.color ?? (await nextColor(db, vehicleId));
  const [row] = await db
    .insert(vehicleDrivers)
    .values({ vehicleId, name: input.name, color, createdBy })
    .returning({ id: vehicleDrivers.id });
  if (!row) throw new Error('Driver insert returned no row');
  return row.id;
}

export async function updateDriver(
  db: AppDb,
  driverId: string,
  changes: { name?: string; color?: string; archivedAt?: Date | null }
): Promise<void> {
  await db.update(vehicleDrivers).set(changes).where(eq(vehicleDrivers.id, driverId));
}
