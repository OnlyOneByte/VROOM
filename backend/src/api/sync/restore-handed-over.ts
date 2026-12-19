import { sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import type { ParsedBackupData } from '../../types';
import { chunk } from '../../utils/chunk';

type Row = Record<string, unknown>;

export interface HandedOverCar {
  id: string;
  name: string;
}

export async function handedOverCars(
  tx: AsyncHandle,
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

const has = (ids: Set<string>, value: unknown) => value != null && ids.has(String(value));

function idsWhere(rows: Row[] | undefined, keep: (row: Row) => boolean): Set<string> {
  return new Set((rows ?? []).filter(keep).map((row) => String(row.id)));
}

function drop<T extends Row[] | undefined>(rows: T, gone: (row: Row) => boolean): T {
  return (rows ? rows.filter((row) => !gone(row)) : rows) as T;
}

export function withoutCars(data: ParsedBackupData, cars: Set<string>): ParsedBackupData {
  if (cars.size === 0) return data;
  const onCar = (row: Row) => has(cars, row.vehicleId);
  const leaving: Record<string, Set<string>> = {
    vehicle: cars,
    expense: idsWhere(data.expenses, onCar),
    odometer_entry: idsWhere(data.odometer, onCar),
  };
  const trips = idsWhere(data.trips, onCar);
  const photos = idsWhere(data.photos, (row) =>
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
    expenses: drop(data.expenses, onCar),
    odometer: drop(data.odometer, onCar),
    trips: drop(data.trips, onCar),
    tripCheckins: drop(data.tripCheckins, (row) => onCar(row) || has(trips, row.tripId)),
    insuranceTermVehicles: drop(data.insuranceTermVehicles, onCar),
    insuranceCoverages: drop(data.insuranceCoverages, onCar),
    insuranceClaims: data.insuranceClaims?.map((row) =>
      onCar(row) ? { ...row, vehicleId: null } : row
    ),
    vehicleShares: drop(data.vehicleShares, onCar),
    photos: drop(data.photos, (row) => has(photos, row.id)),
    photoRefs: drop(data.photoRefs, (row) => has(photos, row.photoId)),
    reminders: drop(data.reminders, (row) => has(reminders, row.id)),
    reminderVehicles: drop(data.reminderVehicles, onCar),
    reminderNotifications: drop(data.reminderNotifications, (row) =>
      has(reminders, row.reminderId)
    ),
  };
}
