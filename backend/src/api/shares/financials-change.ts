import { eq, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import { lockAll, lockOverridesOf, lockStatement, lockTargets } from '../../db/row-locks';
import { users, type VehicleShare, vehicleShares, vehicles } from '../../db/schema';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import { FINANCIAL_READS, refuseOverManager, setShownFinancials } from '../../permissions/grants';
import * as roleRepo from '../roles/repository';
import { isActiveShareStatus } from './repository';

interface FinancialsChange {
  share: VehicleShare;
  show: boolean;
  actorId: string;
  ownerId: string | null;
}

const OWNER_SET = 'Only the owner can change what the owner set';

export async function lockedShare(
  tx: AppHandle,
  id: string,
  actorId: string
): Promise<VehicleShare> {
  const thisShare = eq(vehicleShares.id, id);
  const car = sql`select ${vehicleShares.vehicleId} from ${vehicleShares} where ${thisShare}`;
  const member = sql`select ${vehicleShares.sharedWithId} from ${vehicleShares} where ${thisShare}`;
  await lockAll(tx, [
    ...lockTargets('key share', [
      sql`select 1 from ${vehicles} where ${vehicles.id} in (${car})`,
      sql`select 1 from ${users} where (${users.id} in (${member}) or ${eq(users.id, actorId)})`,
    ]),
    ...lockTargets('no key update', [sql`select 1 from ${vehicleShares} where ${thisShare}`]),
  ]);
  const share = await tx
    .select()
    .from(vehicleShares)
    .where(eq(vehicleShares.id, id))
    .then(firstRow);
  if (!share) throw new NotFoundError('Share');
  if (!isActiveShareStatus(share.status)) {
    throw new ConflictError('This share is no longer active');
  }
  return share;
}

export async function setInvitationFinancials(tx: AppHandle, change: FinancialsChange) {
  const { share, show, actorId, ownerId } = change;
  if (share.financialsShownBy === ownerId && actorId !== ownerId) {
    throw new ForbiddenError(OWNER_SET);
  }
  await tx
    .update(vehicleShares)
    .set({ financialsShownBy: show ? actorId : null, updatedAt: new Date() })
    .where(eq(vehicleShares.id, share.id));
}

export async function setMemberFinancials(tx: AppHandle, change: FinancialsChange) {
  const { share, show, actorId, ownerId } = change;
  if (!share.sharedWithId) throw new ConflictError('This share is no longer active');
  const member = { vehicleId: share.vehicleId, userId: share.sharedWithId };
  await lockOverridesOf(tx, member.userId, 'vehicle', member.vehicleId);
  const guard = { ...member, ownerId, actorId, targetId: share.sharedWithId };
  await refuseOverManager(tx, guard, show ? [...FINANCIAL_READS] : []);
  const setByOwner = await roleRepo.hasVehicleOverridesSetBy(
    tx,
    member,
    ownerId ?? '',
    FINANCIAL_READS
  );
  if (setByOwner && actorId !== ownerId) throw new ForbiddenError(OWNER_SET);
  await setShownFinancials(tx, { ...member, setBy: actorId }, show);
}

export interface SeenShare {
  status: string;
  level: string;
}

export async function lockShareAsSeen(tx: AppHandle, id: string): Promise<SeenShare | undefined> {
  if (!dbCapabilities().rowLocks) return undefined;
  const thisShare = eq(vehicleShares.id, id);
  const car = sql`select ${vehicleShares.vehicleId} from ${vehicleShares} where ${thisShare}`;
  const held = lockStatement([
    ...lockTargets('key share', [sql`select 1 from ${vehicles} where ${vehicles.id} in (${car})`]),
    ...lockTargets('no key update', [sql`select 1 from ${vehicleShares} where ${thisShare}`]),
  ]);
  const seen = sql`select ${vehicleShares.status} as status, ${vehicleShares.level} as level from ${vehicleShares} where ${thisShare}`;
  const [row] = await rawAll<Partial<SeenShare>>(
    tx,
    sql`with seen_share as (${seen}), held as (${held}) select seen_share.status, seen_share.level from held left join seen_share on true`
  );
  return row?.status == null || row.level == null
    ? undefined
    : { status: row.status, level: row.level };
}

export function changedSinceSeen(seen: SeenShare | undefined, now: SeenShare): boolean {
  return seen !== undefined && (seen.status !== now.status || seen.level !== now.level);
}
