import { and, eq, type SQL, sql } from 'drizzle-orm';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { users, vehicleTransfers } from '../../db/schema';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import { resolverFor } from '../../permissions/grants';
import type { Resolver, Resource } from '../../permissions/resolve';
import { refuseOutranking } from '../../permissions/role-managers';
import { liveTransfer } from '../transfers/repository';
import { linkedCarCountOf } from './deletion-purge';
import { DEMO_USER_ID } from './demo-account';

export const ACCOUNTS_DELETE_PERMISSION = 'server.users.delete';
export const OUTRANKED = 'Only someone who can manage roles can delete this account';

const SERVER: Resource = { kind: 'server' };

export interface TargetAccount {
  id: string;
  email: string;
  displayName: string;
  linkedCars: number;
  handOversWaiting: number;
}

export function liveOfferTo(targetId: string): SQL | undefined {
  return and(eq(vehicleTransfers.toUserId, targetId), liveTransfer());
}

export function liveOfferCountOf(db: AppHandle, targetId: string): SQL<number> {
  const counted = db
    .select({ count: sql<number>`cast(count(*) as integer)` })
    .from(vehicleTransfers)
    .where(liveOfferTo(targetId));
  return sql<number>`(${counted})`.mapWith(Number);
}

export function refuseSelf(actorId: string, targetId: string): void {
  if (actorId === targetId) {
    throw new ConflictError('Delete your own account from Settings, not from here');
  }
}

export async function targetFor(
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
      handOversWaiting: liveOfferCountOf(db, targetId),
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

export async function heldTargetFor(
  tx: AppHandle,
  actorId: string,
  targetId: string
): Promise<TargetAccount> {
  return targetFor(tx, await resolverFor(actorId, [SERVER], tx), actorId, targetId);
}
