import { and, eq, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAccountMoney, lockAll } from '../../db/row-locks';
import { sessions, users, vehicleShares, vehicles } from '../../db/schema';
import {
  AppError,
  AuthenticationError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import { resolverFor } from '../../permissions/grants';
import type { Resolver, Resource } from '../../permissions/resolve';
import { refuseOutranking, roleManagersLock } from '../../permissions/role-managers';
import { userRowsInIdOrder } from './account-lock-order';
import {
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  type ScheduleGuard,
  scheduleDeletion,
} from './deletion';
import { linkedCarCountOf, locksOnItsOwnRows, noLinkedCarOf } from './deletion-purge';
import { DEMO_USER_ID } from './demo-account';

const ACCOUNTS_DELETE_PERMISSION = 'server.users.delete';
const OUTRANKED = 'Only someone who can manage roles can delete this account';

const SERVER: Resource = { kind: 'server' };

export interface AdminActor {
  id: string;
  sessionId: string;
}

export type AdminDeletionPreview = Omit<DeletionPreview, 'sharedVehicles'>;

interface TargetAccount {
  id: string;
  email: string;
  displayName: string;
  linkedCars: number;
}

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

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const secondsOf = (now: Date) => Math.floor(now.getTime() / 1000);

function refuseSelf(actorId: string, targetId: string): void {
  if (actorId === targetId) {
    throw new ConflictError('Delete your own account from Settings, not from here');
  }
}

async function targetFor(
  db: AppHandle,
  actor: Resolver,
  actorId: string,
  targetId: string
): Promise<TargetAccount> {
  refuseSelf(actorId, targetId);
  const target = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      linkedCars: linkedCarCountOf(db, targetId),
    })
    .from(users)
    .where(eq(users.id, targetId))
    .then(firstRow);
  if (!target || target.id === DEMO_USER_ID) throw new NotFoundError('Account');
  if (!actor.can(ACCOUNTS_DELETE_PERMISSION, SERVER).allow) {
    throw new ForbiddenError("You don't have permission to do that");
  }
  await refuseOutranking(db, actor, target.id, OUTRANKED);
  return target;
}

async function heldTargetFor(
  tx: AppHandle,
  actorId: string,
  targetId: string
): Promise<TargetAccount> {
  return targetFor(tx, await resolverFor(actorId, [SERVER], tx), actorId, targetId);
}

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

function locksAfterItsCars(actor: AdminActor, userId: string): LockTarget[] {
  return [
    {
      strength: 'share',
      rows: sql`select 1 from ${vehicleShares} where ${vehicleShares.vehicleId} in (${carsOf(userId)})`,
    },
    ...userRowsInIdOrder([
      [actor.id, 'key share'],
      [userId, 'update'],
    ]),
    {
      strength: 'update',
      rows: sql`select 1 from ${sessions} where ${eq(sessions.userId, userId)}`,
    },
    {
      strength: 'key share',
      rows: sql`select 1 from ${sessions} where ${eq(sessions.id, actor.sessionId)}`,
    },
  ];
}

async function lockInSharedOrder(
  tx: AppHandle,
  actor: AdminActor,
  targetId: string
): Promise<void> {
  const itsRows = locksOnItsOwnRows(targetId);
  const [preferences, carsInIdOrder] = [itsRows.slice(0, 1), itsRows.slice(1)];
  await lockAccountMoney(tx, targetId);
  await lockAll(tx, [...roleManagersLock(), ...preferences]);
  await lockAll(tx, [...carsInIdOrder, ...locksAfterItsCars(actor, targetId)]);
}

async function liveSessionOf(tx: AppHandle, actor: AdminActor): Promise<boolean> {
  const [row] = await rawAll<{ expires_at: number | string }>(
    tx,
    sql`select ${sessions.expiresAt} as expires_at from ${sessions} where ${and(eq(sessions.id, actor.sessionId), eq(sessions.userId, actor.id))}`
  );
  return row !== undefined && Number(row.expires_at) > secondsOf(new Date());
}

async function sharedRefusal(targetId: string): Promise<Error> {
  const db = appContext().asyncDb;
  const [row] = await db
    .select({ linked: linkedCarCountOf(db, targetId) })
    .from(users)
    .where(eq(users.id, targetId));
  return new HasSharedCarsError(Math.max(row?.linked ?? 0, 1));
}

export function adminScheduleGuard(
  actor: AdminActor,
  targetId: string,
  confirm: string
): ScheduleGuard {
  return {
    lock: (tx) => lockInSharedOrder(tx, actor, targetId),
    refuse: async (tx) => {
      if (!(await liveSessionOf(tx, actor))) {
        throw new AuthenticationError('Sign in again to delete this account');
      }
      const target = await heldTargetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
      if (target.linkedCars > 0) throw new HasSharedCarsError(target.linkedCars);
    },
    writesOnlyIf: (db) => noLinkedCarOf(db, targetId),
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
