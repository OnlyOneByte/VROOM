import { and, eq, ne, sql } from 'drizzle-orm';
import { rawAll, rawJsonValue } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { expenses, odometerEntries, photos, vehicles } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import type { ParsedBackupData } from '../../types';
import { chunk } from '../../utils/chunk';
import { splitConfigStructuralSchema } from '../expenses/validation';
import {
  absoluteTotalAfterPrune,
  pruneVehicleFromSplitConfig,
} from '../reminders/split-config-helpers';

type Row = Record<string, unknown>;

function splitCars(config: SplitConfig): string[] {
  return config.method === 'even'
    ? config.vehicleIds
    : config.allocations.map((allocation) => allocation.vehicleId);
}

function storedSplit(value: unknown): SplitConfig | null | undefined {
  let raw: unknown;
  try {
    raw = rawJsonValue<unknown>(value);
  } catch {
    return undefined;
  }
  if (raw == null) return null;
  const parsed = splitConfigStructuralSchema.safeParse(raw);
  return parsed.success ? (parsed.data as SplitConfig) : undefined;
}

export function splitWithinLinks<T extends Row>(row: T, links: string[]): T {
  const original = storedSplit(row.expenseSplitConfig);
  if (original === null) return row;
  if (original === undefined) return { ...row, expenseSplitConfig: null };
  let config: SplitConfig | null = original;
  let amount = row.expenseAmount;
  for (const car of splitCars(config).filter((id) => !links.includes(id))) {
    if (!config) break;
    amount = absoluteTotalAfterPrune(config, car) ?? amount;
    config = pruneVehicleFromSplitConfig(config, car);
  }
  if (JSON.stringify(config) === JSON.stringify(original)) return row;
  const stored =
    config && typeof row.expenseSplitConfig === 'string' ? JSON.stringify(config) : config;
  return { ...row, expenseSplitConfig: stored, expenseAmount: amount };
}

function groupsWithoutLegs(rows: Row[], gone: (row: Row) => boolean): Row[] {
  const shrunk = new Set(
    rows.filter((row) => gone(row) && row.groupId).map((row) => String(row.groupId))
  );
  const kept = rows.filter((row) => !gone(row));
  const totals = new Map<string, number>();
  for (const row of kept) {
    const group = row.groupId == null ? '' : String(row.groupId);
    if (!shrunk.has(group)) continue;
    totals.set(group, (totals.get(group) ?? 0) + Number(row.expenseAmount ?? 0));
  }
  return kept.map((row) => {
    const total = totals.get(String(row.groupId));
    return total === undefined ? row : { ...row, groupTotal: total };
  });
}

export interface HandedOverCar {
  id: string;
  name: string;
}

async function handedOverCars(
  tx: AppHandle,
  userId: string,
  data: ParsedBackupData
): Promise<HandedOverCar[]> {
  const ids = [...new Set(data.vehicles.map((row) => String(row.id)))];
  const found: HandedOverCar[] = [];
  for (const batch of chunk(ids)) {
    const listed = sql.join(
      batch.map((id) => sql`${id}`),
      sql`, `
    );
    const given = sql`vehicle_transfers t where t.vehicle_id = v.id
      and t.from_user_id = ${userId} and t.status = 'accepted'`;
    const rows = await rawAll<HandedOverCar>(
      tx,
      sql`select v.id, (select t.vehicle_name from ${given} order by t.decided_at desc limit 1) as name
        from vehicles v where v.id in (${listed}) and v.user_id <> ${userId}
          and exists (select 1 from ${given})`
    );
    found.push(...rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') })));
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

export async function photosOnOtherOwnersVehicles(
  tx: AppHandle,
  userId: string
): Promise<string[]> {
  const mine = (entityType: string) =>
    and(eq(photos.userId, userId), eq(photos.entityType, entityType), ne(vehicles.userId, userId));
  const onExpenses = await tx
    .select({ id: photos.id })
    .from(photos)
    .innerJoin(expenses, eq(expenses.id, photos.entityId))
    .innerJoin(vehicles, eq(vehicles.id, expenses.vehicleId))
    .where(mine('expense'));
  const onOdometer = await tx
    .select({ id: photos.id })
    .from(photos)
    .innerJoin(odometerEntries, eq(odometerEntries.id, photos.entityId))
    .innerJoin(vehicles, eq(vehicles.id, odometerEntries.vehicleId))
    .where(mine('odometer_entry'));
  const onCars = await tx
    .select({ id: photos.id })
    .from(photos)
    .innerJoin(vehicles, eq(vehicles.id, photos.entityId))
    .where(mine('vehicle'));
  return [...onExpenses, ...onOdometer, ...onCars].map((p) => p.id);
}

export async function withoutHandedOverCars(
  tx: AppHandle,
  userId: string,
  data: ParsedBackupData,
  found: HandedOverCar[]
): Promise<ParsedBackupData> {
  found.push(...(await handedOverCars(tx, userId, data)));
  return withoutCars(data, new Set(found.map((car) => car.id)));
}

const has = (ids: Set<string>, value: unknown) => value != null && ids.has(String(value));

function idsWhere(rows: Row[] | undefined, keep: (row: Row) => boolean): Set<string> {
  return new Set((rows ?? []).filter(keep).map((row) => String(row.id)));
}

function drop<T extends Row[] | undefined>(rows: T, gone: (row: Row) => boolean): T {
  return (rows ? rows.filter((row) => !gone(row)) : rows) as T;
}

function withoutCars(data: ParsedBackupData, cars: Set<string>): ParsedBackupData {
  if (cars.size === 0) return data;
  const onCar = (row: Row) => has(cars, row.vehicleId);
  const leaving: Record<string, Set<string>> = {
    vehicle: cars,
    expense: idsWhere(data.expenses, onCar),
    odometer_entry: idsWhere(data.odometer, onCar),
  };
  const trips = idsWhere(data.trips, onCar);
  const gonePhotos = idsWhere(data.photos, (row) =>
    has(leaving[String(row.entityType)] ?? new Set(), row.entityId)
  );
  const stillCovered = new Set(
    (data.reminderVehicles ?? []).filter((row) => !onCar(row)).map((row) => String(row.reminderId))
  );
  const reminders = new Set(
    (data.reminderVehicles ?? [])
      .filter((row) => onCar(row) && !stillCovered.has(String(row.reminderId)))
      .map((row) => String(row.reminderId))
  );
  return {
    ...data,
    vehicles: drop(data.vehicles, (row) => has(cars, row.id)),
    vehicleDrivers: drop(data.vehicleDrivers, onCar),
    financing: drop(data.financing, onCar),
    expenses: groupsWithoutLegs(data.expenses, onCar),
    odometer: drop(data.odometer, onCar),
    trips: drop(data.trips, onCar),
    tripCheckins: drop(data.tripCheckins, (row) => onCar(row) || has(trips, row.tripId)),
    insuranceTermVehicles: drop(data.insuranceTermVehicles, onCar),
    insuranceCoverages: drop(data.insuranceCoverages, onCar),
    insuranceClaims: data.insuranceClaims?.map((row) =>
      onCar(row) ? { ...row, vehicleId: null } : row
    ),
    vehicleShares: drop(data.vehicleShares, onCar),
    photos: drop(data.photos, (row) => has(gonePhotos, row.id)),
    photoRefs: drop(data.photoRefs, (row) => has(gonePhotos, row.photoId)),
    reminders: drop(data.reminders, (row) => has(reminders, row.id)),
    reminderVehicles: drop(data.reminderVehicles, onCar),
    reminderNotifications: drop(data.reminderNotifications, (row) =>
      has(reminders, row.reminderId)
    ),
  };
}
