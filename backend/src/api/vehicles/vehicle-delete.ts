import { repos } from '../../app-context';
import { logger } from '../../utils/logger';
import { deleteStoredPhotoObjects, deleteVehicleWithPhotos } from '../photos/photo-service';

async function logFailureAfterCommittedDelete(
  vehicleId: string,
  cleanUp: () => Promise<unknown>
): Promise<void> {
  try {
    await cleanUp();
  } catch (error) {
    logger.error('Post-delete vehicle cleanup failed (vehicle already deleted)', {
      vehicleId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function deleteOwnedVehicle(vehicleId: string, userId: string): Promise<void> {
  const deleted = await repos().vehicles.deleteInOneStatement(vehicleId, userId);
  if (deleted) {
    await deleteStoredPhotoObjects(deleted.refs, userId, deleted.providers);
    await logFailureAfterCommittedDelete(vehicleId, () =>
      repos().vehicles.cleanUpAfterDeleteInOneStatement(vehicleId, userId, deleted)
    );
    return;
  }

  const splitGroupIdsBeforeCascade = await repos().vehicles.splitGroupIdsOnVehicle(
    vehicleId,
    userId
  );
  await deleteVehicleWithPhotos(vehicleId, userId, () =>
    repos().vehicles.deleteOwned(vehicleId, userId)
  );
  await logFailureAfterCommittedDelete(vehicleId, async () => {
    await repos().vehicles.shrinkSplitGroupsToSurvivingLegs(userId, splitGroupIdsBeforeCascade);
    await repos().reminders.pruneSplitConfigsForDeletedVehicle(userId, vehicleId);
    await repos().reminders.deactivateVehicleless(userId);
  });
}
