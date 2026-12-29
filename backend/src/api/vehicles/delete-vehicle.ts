import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import type { PhotoRef } from '../../db/schema';
import { expenses } from '../../db/schema';
import { chunk } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { nextUpdatedAtFor } from '../expenses/updated-at';
import {
  deleteStoredPhotoObjects,
  type PhotoOwners,
  storedPhotoObjects,
} from '../photos/photo-service';

// Must run before the vehicle delete: the FK cascade removes the legs.
async function splitGroupIdsForVehicle(vehicleId: string, userId: string): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.selectDistinct({ groupId: expenses.groupId })
    .from(expenses)
    .where(
      and(
        eq(expenses.vehicleId, vehicleId),
        eq(expenses.userId, userId),
        isNotNull(expenses.groupId)
      )
    );
  return rows.map((r) => r.groupId).filter((groupId): groupId is string => groupId !== null);
}

async function shrinkSplitGroupsToSurvivingLegs(userId: string, groupIds: string[]): Promise<void> {
  const db = appContext().asyncDb;
  // SQLite caps bound parameters, and inArray binds one per id: keep batches small.
  for (const batch of chunk(groupIds)) {
    const legs = and(eq(expenses.userId, userId), inArray(expenses.groupId, batch));
    await db.transaction(async (tx) => {
      await tx
        .update(expenses)
        .set({
          groupTotal: sql`(SELECT sum(legs.expense_amount) FROM ${expenses} AS legs
            WHERE legs.group_id = ${expenses.groupId} AND legs.user_id = ${expenses.userId})`,
          updatedAt: await nextUpdatedAtFor(tx, legs),
        })
        .where(legs);
    });
  }
}

function logCleanUpFailure(vehicleId: string, error: unknown): void {
  logger.error('Post-delete vehicle cleanup failed (vehicle already deleted)', {
    vehicleId,
    error: error instanceof Error ? error.message : String(error),
  });
}

type FinishRemoval = () => Promise<void>;

async function removeInOneStatement(id: string, ownerId: string): Promise<FinishRemoval | null> {
  const deleted = await repos().vehicles.deleteInOneStatement(id, ownerId);
  if (!deleted) return null;
  return async () => {
    await deleteStoredPhotoObjects(deleted.refs, ownerId, deleted.providers);
    try {
      await repos().vehicles.cleanUpAfterDeleteInOneStatement(id, ownerId, deleted);
    } catch (error) {
      logCleanUpFailure(id, error);
    }
  };
}

async function removeInSteps(id: string, ownerId: string): Promise<FinishRemoval> {
  const splitGroupIds = await splitGroupIdsForVehicle(id, ownerId);
  const refs: PhotoRef[] = [];
  // Photos have no FK: the vehicle cascade would orphan them, so delete them before the row goes.
  const owners: PhotoOwners[] = [
    { entityType: 'vehicle', entityIds: [id] },
    { entityType: 'expense', entityIds: await repos().expenses.findIdsByVehicleId(id) },
    { entityType: 'odometer_entry', entityIds: await repos().odometer.findIdsByVehicleId(id) },
  ];
  for (const { entityType, entityIds } of owners) {
    refs.push(...(await storedPhotoObjects(entityType, entityIds)));
    if (entityIds.length > 0) await repos().photos.deleteByEntities(entityType, entityIds);
  }
  await repos().vehicles.deleteOwned(id, ownerId);
  return async () => {
    await deleteStoredPhotoObjects(refs, ownerId);
    // Errors are logged, not thrown: the delete has already committed, and a retry would 404.
    try {
      await shrinkSplitGroupsToSurvivingLegs(ownerId, splitGroupIds);
      // Split configs are JSON with no FK: prune deleted legs or reminders will target them.
      await repos().reminders.pruneSplitConfigsForDeletedVehicle(ownerId, id);
      await repos().reminders.deactivateVehicleless(ownerId);
    } catch (error) {
      logCleanUpFailure(id, error);
    }
  };
}

export async function deleteOwnedVehicle(id: string, ownerId: string): Promise<void> {
  const finish =
    (await removeInOneStatement(id, ownerId)) ??
    (await appContext().asyncDb.transaction(() => removeInSteps(id, ownerId)));
  await finish();
}

export interface GuardedRemoval {
  before(tx: AppHandle): Promise<void>;
  after(tx: AppHandle): Promise<void>;
}

export async function deleteOwnedVehicleGuarded(
  id: string,
  ownerId: string,
  guard: GuardedRemoval
): Promise<void> {
  const finish = await appContext().asyncDb.transaction(async (tx) => {
    await guard.before(tx);
    const removal = (await removeInOneStatement(id, ownerId)) ?? (await removeInSteps(id, ownerId));
    await guard.after(tx);
    return removal;
  });
  await finish();
}
