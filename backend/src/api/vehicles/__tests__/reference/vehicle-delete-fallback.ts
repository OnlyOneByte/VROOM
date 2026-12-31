import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import { expenses, odometerEntries } from '../../../../db/schema';
import { changeTracker, errorHandler, optionalAuth, requireAuth } from '../../../../middleware';
import { authorize, vehicleParam } from '../../../../permissions/authorize';
import { routeGuard } from '../../../../permissions/route-guard';
import { chunk } from '../../../../utils/chunk';
import { logger } from '../../../../utils/logger';
import { commonSchemas, zValidator } from '../../../../utils/validation';
import { nextUpdatedAtFor } from '../../../expenses/updated-at';
import { deleteStoredPhotoObjects, deleteWithPhotos } from '../../../photos/photo-service';

export const REFERENCE_SHA = '0dbe4043b281161d22ba441a29d9b7747de3ae08';

async function findIdsByVehicleId(
  table: typeof expenses | typeof odometerEntries,
  vehicleId: string
): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select()
    .from(table)
    .where(eq(table.vehicleId, vehicleId));
  return rows.map((r) => (r as { id: string }).id);
}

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

const devVehicleRoutes = new Hono();
devVehicleRoutes.use('*', requireAuth);
devVehicleRoutes.use('*', changeTracker);

devVehicleRoutes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(vehicleParam('id')),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const deleted = await repos().vehicles.deleteInOneStatement(id, user.id);
    if (deleted) {
      await deleteStoredPhotoObjects(deleted.refs, user.id, deleted.providers);
      try {
        await repos().vehicles.cleanUpAfterDeleteInOneStatement(id, user.id, deleted);
      } catch (error) {
        logger.error('Post-delete vehicle cleanup failed (vehicle already deleted)', {
          vehicleId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return c.json({ success: true, message: 'Vehicle deleted successfully' });
    }

    const splitGroupIds = await splitGroupIdsForVehicle(id, user.id);
    await deleteWithPhotos(
      user.id,
      async () => [
        { entityType: 'vehicle', entityIds: [id] },
        { entityType: 'expense', entityIds: await findIdsByVehicleId(expenses, id) },
        { entityType: 'odometer_entry', entityIds: await findIdsByVehicleId(odometerEntries, id) },
      ],
      () => repos().vehicles.deleteOwned(id, user.id)
    );

    try {
      await shrinkSplitGroupsToSurvivingLegs(user.id, splitGroupIds);
      await repos().reminders.pruneSplitConfigsForDeletedVehicle(user.id, id);
      await repos().reminders.deactivateVehicleless(user.id);
    } catch (error) {
      logger.error('Post-delete vehicle cleanup failed (vehicle already deleted)', {
        vehicleId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return c.json({
      success: true,
      message: 'Vehicle deleted successfully',
    });
  }
);

export const devApp = new Hono();
devApp.onError(errorHandler);
devApp.use('/api/*', optionalAuth);
devApp.use('/api/*', routeGuard);
devApp.route('/api/v1/vehicles', devVehicleRoutes);
