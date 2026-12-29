import { and, asc, eq, exists, inArray } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { users, type Vehicle, vehicleShares, vehicles, vehicleTransfers } from '../../db/schema';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { resolverFor } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { refuseOutranking } from '../../permissions/role-managers';
import { recordAudit } from '../audit/audit-log';
import { sendPushes } from '../shares/notifications';
import { offerTransfer, transferChoicesSchema } from '../transfers/offer';
import { liveTransfer } from '../transfers/repository';
import { deleteOwnedVehicle } from '../vehicles/delete-vehicle';
import {
  activeShare,
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  scheduleDeletion,
} from './deletion';
import { DEMO_USER_ID } from './demo-account';

export const ACCOUNTS_DELETE_PERMISSION = 'server.users.delete';

const SERVER: Resource = { kind: 'server' };

export interface AdminActor {
  id: string;
  sessionId: string;
}

export interface PersonOnCar {
  id: string;
  name: string;
}

export interface SharedCarToResolve {
  id: string;
  people: number;
  sharedWith: PersonOnCar[];
  offeredTo: string | null;
  archived: boolean;
}

export interface AdminDeletionPreview extends Omit<DeletionPreview, 'sharedVehicles'> {
  sharedCars: SharedCarToResolve[];
}

interface TargetAccount {
  id: string;
  email: string;
  displayName: string;
}

function refuseSelf(actorId: string, targetId: string): void {
  if (actorId === targetId) {
    throw new ConflictError('Delete your own account from Settings, not from here');
  }
}

async function targetFor(tx: AppHandle, actorId: string, targetId: string): Promise<TargetAccount> {
  refuseSelf(actorId, targetId);
  const target = await tx
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(eq(users.id, targetId))
    .then(firstRow);
  if (!target || target.id === DEMO_USER_ID) throw new NotFoundError('Account');
  const actor = await resolverFor(actorId, [SERVER], tx);
  if (!actor.can(ACCOUNTS_DELETE_PERMISSION, SERVER).allow) {
    throw new ForbiddenError("You don't have permission to do that");
  }
  await refuseOutranking(
    tx,
    actor,
    target.id,
    'Only someone who can manage roles can delete this account'
  );
  return target;
}

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function peopleOn(db: AppHandle, carIds: string[]): Promise<Map<string, PersonOnCar[]>> {
  const rows = await db
    .select({ carId: vehicleShares.vehicleId, id: users.id, name: users.displayName })
    .from(vehicleShares)
    .innerJoin(users, eq(users.id, vehicleShares.sharedWithId))
    .where(and(inArray(vehicleShares.vehicleId, carIds), eq(vehicleShares.status, 'accepted')))
    .orderBy(asc(vehicleShares.vehicleId), asc(users.displayName), asc(users.id));
  const people = new Map<string, PersonOnCar[]>();
  for (const row of rows) {
    people.set(row.carId, [...(people.get(row.carId) ?? []), { id: row.id, name: row.name }]);
  }
  return people;
}

async function carStates(db: AppHandle, carIds: string[]) {
  const rows = await db
    .select({ id: vehicles.id, archivedAt: vehicles.archivedAt, offeredTo: users.displayName })
    .from(vehicles)
    .leftJoin(vehicleTransfers, and(eq(vehicleTransfers.vehicleId, vehicles.id), liveTransfer()))
    .leftJoin(users, eq(users.id, vehicleTransfers.toUserId))
    .where(inArray(vehicles.id, carIds));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function adminDeletionPreview(
  actorId: string,
  targetId: string
): Promise<AdminDeletionPreview> {
  const db = appContext().asyncDb;
  await targetFor(db, actorId, targetId);
  const { sharedVehicles, ...counts } = await deletionPreview(targetId);
  const carIds = sharedVehicles.map((car) => car.id);
  if (carIds.length === 0) return { ...counts, sharedCars: [] };
  const [people, states] = await Promise.all([peopleOn(db, carIds), carStates(db, carIds)]);
  return {
    ...counts,
    sharedCars: sharedVehicles.map((car) => ({
      id: car.id,
      people: car.people,
      sharedWith: people.get(car.id) ?? [],
      offeredTo: states.get(car.id)?.offeredTo ?? null,
      archived: Boolean(states.get(car.id)?.archivedAt),
    })),
  };
}

export function scheduleDeletionByAdmin(
  actor: AdminActor,
  targetId: string,
  confirm: string
): Promise<ScheduledDeletion> {
  refuseSelf(actor.id, targetId);
  return scheduleDeletion(
    { id: targetId, sessionId: actor.sessionId, actorId: actor.id },
    new Date(),
    async (tx) => {
      const target = await targetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
    }
  );
}

async function sharedCarOf(db: AppHandle, ownerId: string, vehicleId: string): Promise<Vehicle> {
  const shared = db
    .select({ id: vehicleShares.id })
    .from(vehicleShares)
    .where(and(eq(vehicleShares.vehicleId, vehicles.id), activeShare(new Date())));
  const car = await db
    .select()
    .from(vehicles)
    .where(and(eq(vehicles.id, vehicleId), eq(vehicles.userId, ownerId), exists(shared)))
    .then(firstRow);
  if (!car) throw new NotFoundError('Shared car');
  return car;
}

export async function handOverSharedCar(
  actorId: string,
  targetId: string,
  vehicleId: string,
  toUserId: string
): Promise<void> {
  const db = appContext().asyncDb;
  const target = await targetFor(db, actorId, targetId);
  const vehicle = await sharedCarOf(db, target.id, vehicleId);
  const { noticed } = await offerTransfer(db, {
    vehicle,
    from: { id: target.id, displayName: target.displayName },
    toUserId,
    choices: transferChoicesSchema.parse({}),
  });
  await recordAudit(db, {
    action: 'account.shared_car_offered',
    actorUserId: actorId,
    targetType: 'user',
    targetId: target.id,
  });
  if (noticed.push) sendPushes([noticed.push]);
}

export async function deleteSharedCar(
  actorId: string,
  targetId: string,
  vehicleId: string
): Promise<void> {
  const db = appContext().asyncDb;
  const target = await targetFor(db, actorId, targetId);
  await sharedCarOf(db, target.id, vehicleId);
  await deleteOwnedVehicle(vehicleId, target.id);
  await recordAudit(db, {
    action: 'account.shared_car_deleted',
    actorUserId: actorId,
    targetType: 'user',
    targetId: target.id,
  });
}
