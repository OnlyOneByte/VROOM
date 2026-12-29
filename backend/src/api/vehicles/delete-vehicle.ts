import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { expenses } from '../../db/schema';
import { chunk } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { nextUpdatedAtFor } from '../expenses/updated-at';
import { deleteStoredPhotoObjects, deleteWithPhotos } from '../photos/photo-service';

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

export async function deleteOwnedVehicle(id: string, ownerId: string): Promise<void> {
  const deleted = await repos().vehicles.deleteInOneStatement(id, ownerId);
  if (deleted) {
    await deleteStoredPhotoObjects(deleted.refs, ownerId, deleted.providers);
    try {
      await repos().vehicles.cleanUpAfterDeleteInOneStatement(id, ownerId, deleted);
    } catch (error) {
      logCleanUpFailure(id, error);
    }
    return;
  }

  // Photos have no FK: the vehicle cascade would orphan them, so delete them before the row goes.
  const splitGroupIds = await splitGroupIdsForVehicle(id, ownerId);
  await deleteWithPhotos(
    ownerId,
    async () => [
      { entityType: 'vehicle', entityIds: [id] },
      { entityType: 'expense', entityIds: await repos().expenses.findIdsByVehicleId(id) },
      { entityType: 'odometer_entry', entityIds: await repos().odometer.findIdsByVehicleId(id) },
    ],
    () => repos().vehicles.deleteOwned(id, ownerId)
  );

  // Errors are logged, not thrown: the delete has already committed, and a retry would 404.
  try {
    await shrinkSplitGroupsToSurvivingLegs(ownerId, splitGroupIds);
    // Split configs are JSON with no FK: prune deleted legs or reminders will target them.
    await repos().reminders.pruneSplitConfigsForDeletedVehicle(ownerId, id);
    await repos().reminders.deactivateVehicleless(ownerId);
  } catch (error) {
    logCleanUpFailure(id, error);
  }
}
