import { and, eq, gt, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockAll, rowLock } from '../../db/row-locks';
import { sessions, vehicleShares, vehicles } from '../../db/schema';
import { AppError, AuthenticationError, ValidationError } from '../../errors';
import type { Resolver } from '../../permissions/resolve';
import { heldTargetFor, refuseSelf, targetFor } from './admin-deletion-target';
import {
  activeShare,
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  scheduleDeletion,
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

async function lockedLiveSession(tx: AppHandle, actor: AdminActor, now: Date): Promise<boolean> {
  const session = and(
    eq(sessions.id, actor.sessionId),
    eq(sessions.userId, actor.id),
    gt(sessions.expiresAt, secondsOf(now))
  );
  const rows = await rawAll(tx, sql`select 1 from ${sessions} where ${session}${rowLock('share')}`);
  return rows.length > 0;
}

async function lockedSharedCarCount(tx: AppHandle, ownerId: string, now: Date): Promise<number> {
  await lockAll(tx, [
    { strength: 'update', rows: carsOf(ownerId) },
    {
      strength: 'share',
      rows: sql`select 1 from ${vehicleShares} where ${vehicleShares.vehicleId} in (${carsOf(ownerId)})`,
    },
  ]);
  const [row] = await tx
    .select({ count: sql<number>`cast(count(distinct ${vehicles.id}) as integer)`.mapWith(Number) })
    .from(vehicles)
    .innerJoin(vehicleShares, eq(vehicleShares.vehicleId, vehicles.id))
    .where(and(eq(vehicles.userId, ownerId), activeShare(now)));
  return row?.count ?? 0;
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
    async (tx) => {
      if (!(await lockedLiveSession(tx, actor, now))) {
        throw new AuthenticationError('Sign in again to delete this account');
      }
      const target = await heldTargetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
      const shared = await lockedSharedCarCount(tx, target.id, now);
      if (shared > 0) throw new HasSharedCarsError(shared);
    }
  );
}
