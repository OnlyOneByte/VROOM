import type { Context } from 'hono';
import type { AppHandle } from '../../db/handle';
import type { Expense } from '../../db/schema';
import { grantSnapshot, loadingResolverFor, vehicleResources } from '../../permissions/grants';
import {
  type AsyncGrantSource,
  createLoadingResolver,
  type LoadingResolver,
} from '../../permissions/resolve';
import type { LockedLegsCheck } from './split-service';

function currentGrants(db: AppHandle): AsyncGrantSource {
  const snapshot = (userId: string, vehicleIds: readonly string[]) =>
    grantSnapshot(db, userId, vehicleIds);
  return {
    snapshot,
    serverGrants: async (userId) => (await snapshot(userId, [])).server,
    vehiclesFacts: async (userId, vehicleIds) => (await snapshot(userId, vehicleIds)).vehicles,
  };
}

async function currentResolver(c: Context, db: AppHandle): Promise<LoadingResolver> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  if (actor?.userId !== userId) return loadingResolverFor(userId, db);
  return createLoadingResolver(actor, currentGrants(db));
}

export function withCurrentGrants(
  c: Context,
  requestedCars: readonly string[],
  check: (legs: readonly Expense[]) => Promise<void>
): LockedLegsCheck {
  return async (legs, db) => {
    const current = await currentResolver(c, db);
    await current.load(vehicleResources([...legs.map((leg) => leg.vehicleId), ...requestedCars]));
    const earlier = c.get('resolver');
    c.set('resolver', current);
    try {
      await check(legs);
    } catch (error) {
      c.set('resolver', earlier);
      throw error;
    }
  };
}
