import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { expenses, type VehicleFinancing, vehicleFinancing, vehicles } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { logger } from '../../utils/logger';
import { nextUpdatedAtOf } from '../expenses/updated-at';

const vehicleOwner = sql<
  string | null
>`(select ${vehicles.userId} from ${vehicles} where ${vehicles.id} = ${vehicleFinancing.vehicleId})`;

export async function deactivateFinancing(financingId: string): Promise<VehicleFinancing> {
  const now = new Date();
  const { updated, cleared } = await appContext().asyncDb.transaction(async (tx) => {
    const [found] = await tx
      .update(vehicleFinancing)
      .set({ isActive: false, endDate: now, updatedAt: now })
      .where(eq(vehicleFinancing.id, financingId))
      .returning({ ...getTableColumns(vehicleFinancing), ownerId: vehicleOwner });
    if (!found?.ownerId) {
      throw new NotFoundError('Financing');
    }
    const { ownerId, ...row } = found;
    const linked = and(
      eq(expenses.sourceType, 'financing'),
      eq(expenses.sourceId, financingId),
      eq(expenses.userId, ownerId)
    );
    const detached = await tx
      .update(expenses)
      .set({ sourceType: null, sourceId: null, updatedAt: nextUpdatedAtOf(linked) })
      .where(linked)
      .returning({ id: expenses.id });
    return { updated: row, cleared: detached.length };
  });
  if (cleared > 0) {
    logger.info('Cleared financing source on expenses', { financingId, cleared });
  }
  return updated;
}
