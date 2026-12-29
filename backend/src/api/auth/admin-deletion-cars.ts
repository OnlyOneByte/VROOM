import { and, asc, eq, inArray, lte, ne, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { lockAll, vehicleLocks } from '../../db/row-locks';
import { users, type Vehicle, vehicleShares, vehicles, vehicleTransfers } from '../../db/schema';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { leavesAnAdmin, roleManagersLock } from '../../permissions/role-managers';
import { recordAudit } from '../audit/audit-log';
import { sendPushes } from '../shares/notifications';
import { notExpired } from '../shares/repository';
import { activityTracker } from '../sync/activity-tracker';
import { offerTransfer } from '../transfers/offer';
import { liveTransfer, type TransferChoices } from '../transfers/repository';
import { deleteOwnedVehicleGuarded } from '../vehicles/delete-vehicle';
import { heldTargetFor, type TargetAccount } from './admin-deletion-target';
import { LastAdminError, SHARED_VEHICLE_LIST_LIMIT } from './deletion';
import { linkedToOthers } from './deletion-purge';

export const HAND_OVER_CHOICES_PER_CAR = 10;

const KEEPS_EVERYTHING: TransferChoices = {
  oldOwnerStays: false,
  copyRoles: true,
  reminders: 'copy',
  copyInsuranceCosts: true,
  copyPhotos: true,
};

export interface PersonOnCar {
  id: string;
  name: string;
}

export interface SharedCarToResolve {
  id: string;
  name: string;
  addedAt: number | null;
  people: number;
  invites: number;
  sharedWith: PersonOnCar[];
  offeredTo: string | null;
  archived: boolean;
}

export interface CarsToResolve {
  total: number;
  cars: SharedCarToResolve[];
}

const countOf = (query: SQL) => sql<number>`(${query})`.mapWith(Number);
const secondsOf = (date: Date | null) => (date ? Math.floor(date.getTime() / 1000) : null);

function linkedCarsOf(db: AppHandle, ownerId: string) {
  return db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(and(eq(vehicles.userId, ownerId), linkedToOthers(vehicles.id)))
    .orderBy(asc(vehicles.id))
    .limit(SHARED_VEHICLE_LIST_LIMIT);
}

function sharesOfOwner(ownerId: string, status: SQL): SQL {
  return sql`select cast(count(*) as integer) from ${vehicleShares} where ${and(eq(vehicleShares.vehicleId, vehicles.id), eq(vehicleShares.ownerId, ownerId))} and ${status}`;
}

async function carRows(db: AppHandle, ownerId: string, now: Date) {
  const offered = db
    .select({ name: users.displayName })
    .from(vehicleTransfers)
    .innerJoin(users, eq(users.id, vehicleTransfers.toUserId))
    .where(
      and(
        eq(vehicleTransfers.vehicleId, vehicles.id),
        eq(vehicleTransfers.fromUserId, ownerId),
        liveTransfer()
      )
    )
    .limit(1);
  const pendingInvite = and(eq(vehicleShares.status, 'pending'), notExpired(now)) as SQL;
  return db
    .select({
      id: vehicles.id,
      year: vehicles.year,
      make: vehicles.make,
      model: vehicles.model,
      createdAt: vehicles.createdAt,
      archivedAt: vehicles.archivedAt,
      people: countOf(sharesOfOwner(ownerId, eq(vehicleShares.status, 'accepted') as SQL)),
      invites: countOf(sharesOfOwner(ownerId, pendingInvite)),
      offeredTo: sql<string | null>`(${offered})`,
      total: countOf(
        sql`select cast(count(*) as integer) from ${vehicles} as lv where lv.user_id = ${ownerId} and ${linkedToOthers(sql`lv.id`)}`
      ),
    })
    .from(vehicles)
    .where(and(eq(vehicles.userId, ownerId), inArray(vehicles.id, linkedCarsOf(db, ownerId))))
    .orderBy(asc(vehicles.id));
}

async function handOverChoices(
  db: AppHandle,
  ownerId: string,
  actorId: string,
  carIds: string[]
): Promise<Map<string, PersonOnCar[]>> {
  const ranked = db
    .select({
      carId: vehicleShares.vehicleId,
      personId: sql<string>`${users.id}`.as('person_id'),
      name: users.displayName,
      place:
        sql<number>`row_number() over (partition by ${vehicleShares.vehicleId} order by ${users.displayName}, ${users.id})`
          .mapWith(Number)
          .as('place'),
    })
    .from(vehicleShares)
    .innerJoin(users, eq(users.id, vehicleShares.sharedWithId))
    .innerJoin(
      vehicles,
      and(eq(vehicles.id, vehicleShares.vehicleId), eq(vehicles.userId, ownerId))
    )
    .where(
      and(
        inArray(vehicleShares.vehicleId, carIds),
        eq(vehicleShares.ownerId, ownerId),
        eq(vehicleShares.status, 'accepted'),
        ne(vehicleShares.sharedWithId, actorId)
      )
    )
    .as('ranked');
  const rows = await db
    .select({ carId: ranked.carId, id: ranked.personId, name: ranked.name })
    .from(ranked)
    .where(lte(ranked.place, HAND_OVER_CHOICES_PER_CAR))
    .orderBy(asc(ranked.carId), asc(ranked.place));
  const people = new Map<string, PersonOnCar[]>();
  for (const row of rows) {
    people.set(row.carId, [...(people.get(row.carId) ?? []), { id: row.id, name: row.name }]);
  }
  return people;
}

export function carsToResolve(
  ownerId: string,
  actorId: string,
  now = new Date()
): Promise<CarsToResolve> {
  return appContext().asyncDb.transaction(
    async (tx) => {
      const rows = await carRows(tx, ownerId, now);
      if (rows.length === 0) return { total: 0, cars: [] };
      const people = await handOverChoices(
        tx,
        ownerId,
        actorId,
        rows.map((row) => row.id)
      );
      return {
        total: rows[0]?.total ?? 0,
        cars: rows.map((row) => ({
          id: row.id,
          name: `${row.year} ${row.make} ${row.model}`,
          addedAt: secondsOf(row.createdAt),
          people: row.people,
          invites: row.invites,
          sharedWith: people.get(row.id) ?? [],
          offeredTo: row.offeredTo ?? null,
          archived: row.archivedAt !== null,
        })),
      };
    },
    { mode: 'read' }
  );
}

export async function linkedCarRefs(
  db: AppHandle,
  ownerId: string
): Promise<{ id: string; people: number }[]> {
  const rows = await db
    .select({
      id: vehicles.id,
      people: countOf(sharesOfOwner(ownerId, eq(vehicleShares.status, 'accepted') as SQL)),
    })
    .from(vehicles)
    .where(and(eq(vehicles.userId, ownerId), inArray(vehicles.id, linkedCarsOf(db, ownerId))))
    .orderBy(asc(vehicles.id));
  return rows;
}

function linksOf(vehicleId: string): SQL[] {
  return [
    sql`select 1 from ${vehicleShares} where ${eq(vehicleShares.vehicleId, vehicleId)}`,
    sql`select 1 from ${vehicleTransfers} where ${and(eq(vehicleTransfers.vehicleId, vehicleId), eq(vehicleTransfers.status, 'pending'))}`,
  ];
}

async function heldDisposition(
  tx: AppHandle,
  actorId: string,
  targetId: string,
  vehicleId: string
): Promise<{ target: TargetAccount; car: Vehicle }> {
  await lockAll(tx, [
    ...roleManagersLock(),
    ...vehicleLocks([vehicleId]),
    ...linksOf(vehicleId).map((rows) => ({ strength: 'share' as const, rows })),
  ]);
  const target = await heldTargetFor(tx, actorId, targetId);
  if (!(await leavesAnAdmin(tx, target.id))) throw new LastAdminError();
  const car = await tx
    .select()
    .from(vehicles)
    .where(
      and(eq(vehicles.id, vehicleId), eq(vehicles.userId, target.id), linkedToOthers(vehicles.id))
    )
    .then(firstRow);
  if (!car) throw new NotFoundError('Shared car');
  return { target, car };
}

export async function handOverSharedCar(
  actorId: string,
  targetId: string,
  vehicleId: string,
  toUserId: string
): Promise<void> {
  if (toUserId === actorId) {
    throw new ValidationError('Choose someone it is shared with, other than yourself');
  }
  const noticed = await appContext().asyncDb.transaction(async (tx) => {
    const { target, car } = await heldDisposition(tx, actorId, targetId, vehicleId);
    if (car.archivedAt) {
      throw new ConflictError("Archived cars can't be handed over. Delete it instead.");
    }
    const offer = await offerTransfer(tx, {
      vehicle: car,
      from: { id: target.id, displayName: target.displayName },
      toUserId,
      choices: KEEPS_EVERYTHING,
    });
    await recordAudit(tx, {
      action: 'account.shared_car_offered',
      actorUserId: actorId,
      targetType: 'user',
      targetId: target.id,
    });
    return offer.noticed;
  });
  if (noticed.push) sendPushes([noticed.push]);
}

export async function deleteSharedCar(
  actorId: string,
  targetId: string,
  vehicleId: string
): Promise<void> {
  await deleteOwnedVehicleGuarded(vehicleId, targetId, {
    before: async (tx) => {
      await heldDisposition(tx, actorId, targetId, vehicleId);
    },
    after: (tx) =>
      recordAudit(tx, {
        action: 'account.shared_car_deleted',
        actorUserId: actorId,
        targetType: 'user',
        targetId,
      }),
  });
  await activityTracker.markDataChanged(targetId);
}
