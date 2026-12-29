import { and, eq, notExists, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAccountMoney, lockAll, rowLock } from '../../db/row-locks';
import { sessions, users, vehicleShares, vehicles, vehicleTransfers } from '../../db/schema';
import { AppError, AuthenticationError, ValidationError } from '../../errors';
import type { Resolver } from '../../permissions/resolve';
import { roleManagersLock } from '../../permissions/role-managers';
import {
  heldTargetFor,
  liveOfferCountOf,
  liveOfferTo,
  refuseSelf,
  targetFor,
} from './admin-deletion-target';
import {
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  type ScheduleGuard,
  scheduleDeletion,
} from './deletion';
import { linkedCarCountOf, locksOnItsOwnRows, noLinkedCarOf } from './deletion-purge';

export interface AdminActor {
  id: string;
  sessionId: string;
}

export type AdminDeletionPreview = Omit<DeletionPreview, 'sharedVehicles'>;

export class HasSharedCarsError extends AppError {
  constructor(count: number) {
    super(
      'This account still shares cars. They must hand them over or delete them before an admin can delete the account',
      409,
      true,
      { count }
    );
  }

  override get code(): string {
    return 'has_shared_cars';
  }
}

export class HasPendingHandOverError extends AppError {
  constructor() {
    super(
      'This account has a car hand-over waiting for it. They must accept or decline it before an admin can delete the account',
      409,
      true
    );
  }

  override get code(): string {
    return 'has_pending_hand_over';
  }
}

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const secondsOf = (now: Date) => Math.floor(now.getTime() / 1000);

export async function adminDeletionPreview(
  actor: Resolver,
  actorId: string,
  targetId: string
): Promise<AdminDeletionPreview> {
  const target = await targetFor(appContext().asyncDb, actor, actorId, targetId);
  const { sharedVehicles: _, ...counts } = await deletionPreview(targetId);
  return { ...counts, sharedVehicleCount: target.linkedCars };
}

const carsOf = (ownerId: string) =>
  sql`select ${vehicles.id} from ${vehicles} where ${eq(vehicles.userId, ownerId)}`;

function locksAfterItsCars(userId: string): LockTarget[] {
  return [
    {
      strength: 'share',
      rows: sql`select 1 from ${vehicleShares} where ${vehicleShares.vehicleId} in (${carsOf(userId)})`,
    },
    {
      strength: 'update',
      rows: sql`select 1 from ${users} where ${eq(users.id, userId)}`,
    },
    {
      strength: 'update',
      rows: sql`select 1 from ${sessions} where ${eq(sessions.userId, userId)}`,
    },
  ];
}

const sessionOf = (actor: AdminActor) =>
  and(eq(sessions.id, actor.sessionId), eq(sessions.userId, actor.id));

function actorSessionLock(actor: AdminActor): LockTarget {
  return { strength: 'share', rows: sql`select 1 from ${sessions} where ${sessionOf(actor)}` };
}

async function lockInSharedOrder(
  tx: AppHandle,
  actor: AdminActor,
  targetId: string
): Promise<void> {
  const itsRows = locksOnItsOwnRows(targetId);
  const [preferences, carsInIdOrder] = [itsRows.slice(0, 1), itsRows.slice(1)];
  await lockAccountMoney(tx, targetId);
  await lockAll(tx, [...roleManagersLock(), ...preferences, actorSessionLock(actor)]);
  await lockAll(tx, [...carsInIdOrder, ...locksAfterItsCars(targetId)]);
}

async function lockedLiveSession(tx: AppHandle, actor: AdminActor): Promise<boolean> {
  const [row] = await rawAll<{ expires_at: number | string }>(
    tx,
    sql`select ${sessions.expiresAt} as expires_at from ${sessions} where ${sessionOf(actor)}${rowLock('share')}`
  );
  return row !== undefined && Number(row.expires_at) > secondsOf(new Date());
}

function nothingBlocksThePurge(db: AppHandle, targetId: string): SQL {
  const waitingOffer = db
    .select({ id: vehicleTransfers.id })
    .from(vehicleTransfers)
    .where(liveOfferTo(targetId));
  return sql`(${noLinkedCarOf(db, targetId)} and ${notExists(waitingOffer)})`;
}

async function sharedRefusal(targetId: string): Promise<Error> {
  const db = appContext().asyncDb;
  const [row] = await db
    .select({
      linked: linkedCarCountOf(db, targetId),
      waiting: liveOfferCountOf(db, targetId),
    })
    .from(users)
    .where(eq(users.id, targetId));
  const linked = row?.linked ?? 0;
  if (linked === 0 && (row?.waiting ?? 0) > 0) return new HasPendingHandOverError();
  return new HasSharedCarsError(Math.max(linked, 1));
}

export function adminScheduleGuard(
  actor: AdminActor,
  targetId: string,
  confirm: string
): ScheduleGuard {
  return {
    lock: (tx) => lockInSharedOrder(tx, actor, targetId),
    refuse: async (tx) => {
      if (!(await lockedLiveSession(tx, actor))) {
        throw new AuthenticationError('Sign in again to delete this account');
      }
      const target = await heldTargetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
      if (target.linkedCars > 0) throw new HasSharedCarsError(target.linkedCars);
      if (target.handOversWaiting > 0) throw new HasPendingHandOverError();
    },
    writesOnlyIf: (db) => nothingBlocksThePurge(db, targetId),
    refuseShared: () => sharedRefusal(targetId),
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
    adminScheduleGuard(actor, targetId, confirm)
  );
}
