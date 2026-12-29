import { and, eq, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockAll, rowLock } from '../../db/row-locks';
import { sessions, vehicleShares, vehicles } from '../../db/schema';
import { AppError, AuthenticationError, ValidationError } from '../../errors';
import type { Resolver } from '../../permissions/resolve';
import { heldTargetFor, refuseSelf, targetFor } from './admin-deletion-target';
import {
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  type ScheduleGuard,
  scheduleDeletion,
  sharedCarCount,
} from './deletion';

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

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const secondsOf = (now: Date) => Math.floor(now.getTime() / 1000);

export async function adminDeletionPreview(
  actor: Resolver,
  actorId: string,
  targetId: string
): Promise<AdminDeletionPreview> {
  await targetFor(appContext().asyncDb, actor, actorId, targetId);
  const { sharedVehicles: _, ...counts } = await deletionPreview(targetId);
  return counts;
}

const carsOf = (ownerId: string) =>
  sql`select ${vehicles.id} from ${vehicles} where ${eq(vehicles.userId, ownerId)}`;

async function lockedLiveSession(tx: AppHandle, actor: AdminActor): Promise<boolean> {
  const mine = and(eq(sessions.id, actor.sessionId), eq(sessions.userId, actor.id));
  const [row] = await rawAll<{ expires_at: number | string }>(
    tx,
    sql`select ${sessions.expiresAt} as expires_at from ${sessions} where ${mine}${rowLock('share')}`
  );
  return row !== undefined && Number(row.expires_at) > secondsOf(new Date());
}

async function lockedSharedCarCount(tx: AppHandle, ownerId: string, now: Date): Promise<number> {
  await lockAll(tx, [
    { strength: 'update', rows: carsOf(ownerId) },
    {
      strength: 'share',
      rows: sql`select 1 from ${vehicleShares} where ${vehicleShares.vehicleId} in (${carsOf(ownerId)})`,
    },
  ]);
  return sharedCarCount(tx, ownerId, now);
}

export function adminScheduleGuard(
  actor: AdminActor,
  targetId: string,
  confirm: string,
  now: Date
): ScheduleGuard {
  return {
    refuse: async (tx) => {
      if (!(await lockedLiveSession(tx, actor))) {
        throw new AuthenticationError('Sign in again to delete this account');
      }
      const target = await heldTargetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
      const shared = await lockedSharedCarCount(tx, target.id, now);
      if (shared > 0) throw new HasSharedCarsError(shared);
    },
    refuseShared: (count) => new HasSharedCarsError(count),
  };
}

export function scheduleDeletionByAdmin(
  actor: AdminActor,
  targetId: string,
  confirm: string
): Promise<ScheduledDeletion> {
  refuseSelf(actor.id, targetId);
  const now = new Date();
  return scheduleDeletion(
    { id: targetId, sessionId: actor.sessionId, actorId: actor.id },
    now,
    adminScheduleGuard(actor, targetId, confirm, now)
  );
}
