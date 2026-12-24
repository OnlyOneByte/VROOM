import type { Context } from 'hono';
import { appContext, repos } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { ForbiddenError, NotFoundError, ReminderChangedError } from '../../errors';
import { requireCan, routeRuleOf, vehicleEntry } from '../../permissions/authorize';
import { grantSnapshot, loadingResolverFor, vehicleResources } from '../../permissions/grants';
import {
  createLoadingResolver,
  type LoadingResolver,
  type Resource,
} from '../../permissions/resolve';
import type { LockedReminder } from './reminder-locks';
import type { ReminderWithVehicles } from './repository';

export interface LockRequest {
  id: string;
  knownCars: readonly string[];
  extraCars?: readonly string[] | undefined;
  withCurrency: boolean;
}

export type LockedWrite<T> = (locked: LockedReminder, tx: AppHandle) => Promise<T>;

const ATTEMPTS = 3;

class LinksMoved extends Error {
  constructor(
    readonly vehicleIds: string[],
    readonly updatedAt: Date | null
  ) {
    super('The reminder moved to other cars before its lock');
  }
}

export function reminderResources(c: Context, existing: ReminderWithVehicles): Resource[] {
  const { reminder, vehicleIds } = existing;
  if (vehicleIds.length > 0) {
    return vehicleIds.map((vehicleId) =>
      vehicleEntry(vehicleId, reminder.userId, reminder.createdBy)
    );
  }
  if (reminder.userId !== c.get('user').id) throw new NotFoundError('Reminder');
  return [{ kind: 'account', userId: reminder.userId }];
}

export function requireRoutePermission(c: Context, resources: readonly Resource[]): void {
  const rule = routeRuleOf(c);
  if (typeof rule !== 'string' || resources.length === 0) throw new ForbiddenError();
  for (const resource of resources) requireCan(c, rule, resource);
}

function resolverInTransaction(c: Context): Promise<LoadingResolver> | LoadingResolver {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  if (actor?.userId !== userId) return loadingResolverFor(userId);
  const db = appContext().asyncDb;
  return createLoadingResolver(actor, {
    snapshot: (user, ids) => grantSnapshot(db, user, ids),
    serverGrants: async (user) => (await grantSnapshot(db, user, [])).server,
    vehiclesFacts: async (user, ids) => (await grantSnapshot(db, user, ids)).vehicles,
  });
}

async function withGrantsReadNow<T>(
  c: Context,
  cars: readonly string[],
  run: () => Promise<T>
): Promise<T> {
  const before = c.get('resolver');
  const resolver = await resolverInTransaction(c);
  await resolver.load(vehicleResources(cars));
  c.set('resolver', resolver);
  try {
    return await run();
  } finally {
    if (before) c.set('resolver', before);
  }
}

function attempt<T>(
  c: Context,
  request: LockRequest,
  cars: readonly string[],
  write: LockedWrite<T>
): Promise<T> {
  return appContext().asyncDb.transaction(async (tx) => {
    const locked = await repos().reminders.lockForWrite(request.id, cars, request.withCurrency);
    if (!locked) throw new NotFoundError('Reminder');
    const unlocked = locked.vehicleIds.some((vehicleId) => !cars.includes(vehicleId));
    if (dbCapabilities().rowLocks && unlocked) {
      throw new LinksMoved(locked.vehicleIds, locked.reminder.updatedAt);
    }
    return withGrantsReadNow(c, [...new Set([...cars, ...locked.vehicleIds])], () =>
      write(locked, tx)
    );
  });
}

export async function underReminderLocks<T>(
  c: Context,
  request: LockRequest,
  write: LockedWrite<T>
): Promise<T> {
  let known = request.knownCars;
  for (let tries = 1; ; tries++) {
    const cars = [...new Set([...known, ...(request.extraCars ?? [])])].sort();
    try {
      return await attempt(c, request, cars, write);
    } catch (error) {
      if (!(error instanceof LinksMoved)) throw error;
      if (tries >= ATTEMPTS) throw new ReminderChangedError(error.updatedAt);
      known = error.vehicleIds;
    }
  }
}
