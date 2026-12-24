import type { Context } from 'hono';
import { carChangedHands } from '../../db/row-locks';
import { loadResolver } from '../../permissions/grants';

export async function authorizedOwner(
  c: Context,
  row: { vehicleId: string; userId: string }
): Promise<string> {
  const resolver = await loadResolver(c, [{ kind: 'vehicle', vehicleId: row.vehicleId }]);
  if (resolver.ownerOf(row.vehicleId) !== row.userId) throw carChangedHands();
  return row.userId;
}
