import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../../app-context';
import { expenses, odometerEntries } from '../../../../db/schema';
import { deleteWithPhotos } from '../../../photos/photo-service';

export const REFERENCE_SHA = '74879c07e26ea61c526fc98dc56fca5c051c9563';

async function devIds(table: typeof expenses | typeof odometerEntries, vehicleId: string) {
  const rows = await appContext()
    .asyncDb.select()
    .from(table)
    .where(eq(table.vehicleId, vehicleId));
  return rows.map((row) => row.id);
}

export function deleteVehicleOnDev(id: string, userId: string) {
  return deleteWithPhotos(
    userId,
    async () => [
      { entityType: 'vehicle', entityIds: [id] },
      { entityType: 'expense', entityIds: await devIds(expenses, id) },
      { entityType: 'odometer_entry', entityIds: await devIds(odometerEntries, id) },
    ],
    () => repos().vehicles.deleteOwned(id, userId)
  );
}
