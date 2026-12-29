import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { expenses, type VehicleFinancing, vehicleFinancing } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { logger } from '../../utils/logger';
import { nextUpdatedAt } from '../expenses/updated-at';

export async function deactivateFinancing(
  financingId: string,
  userId: string
): Promise<VehicleFinancing> {
  const now = new Date();
  const linked = and(
    eq(expenses.sourceType, 'financing'),
    eq(expenses.sourceId, financingId),
    eq(expenses.userId, userId)
  );
  const { updated, cleared } = await appContext().asyncDb.transaction(async (tx) => {
    const [found] = await tx
      .update(vehicleFinancing)
      .set({ isActive: false, endDate: now, updatedAt: now })
      .where(eq(vehicleFinancing.id, financingId))
      .returning({
        ...getTableColumns(vehicleFinancing),
        latestLinkedUpdate:
          sql<Date | null>`(select max(${expenses.updatedAt}) from ${expenses} where ${linked})`.mapWith(
            expenses.updatedAt
          ),
      });
    if (!found) {
      throw new NotFoundError('Resource');
    }
    const { latestLinkedUpdate, ...row } = found;
    const detached = await tx
      .update(expenses)
      .set({ sourceType: null, sourceId: null, updatedAt: nextUpdatedAt([latestLinkedUpdate]) })
      .where(linked)
      .returning({ id: expenses.id });
    return { updated: row, cleared: detached.length };
  });
  if (cleared > 0) {
    logger.info('Cleared financing source on expenses', { financingId, cleared });
  }
  return updated;
}
