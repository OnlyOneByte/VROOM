import type { Context, MiddlewareHandler } from 'hono';
import { appContext, repos } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { ForbiddenError, NotFoundError, ReminderChangedError } from '../../errors';
import { requireCan, routeRuleOf, vehicleEntry } from '../../permissions/authorize';
import {
  loadingResolverFor,
  loadResolver,
  primeRequestResolver,
  snapshotUnion,
  vehicleResources,
} from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { markSafeBeforeSession } from '../../permissions/route-guard';
import { currencyAtCheck } from '../settings/money-scale';
import { DEFAULT_CURRENCY } from '../settings/repository';
import type { LockedReminder, LockedRows } from './reminder-locks';
import type { ReminderWithVehicles } from './repository';

export type LockedWrite<T> = (locked: LockedReminder, tx: AppHandle) => Promise<T>;

export type CurrencyUse = 'locked' | 'read' | 'none';

export interface LockRequest {
  seen: ReminderWithVehicles | undefined;
  destinations?: readonly string[] | undefined;
  currency: CurrencyUse;
}

const DESTINATION_PERMISSION = 'vehicle.reminder.write';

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

export function requireLocksHeld(locked: LockedReminder): void {
  if (!locked.scopeHeld) throw new ReminderChangedError(null);
}

class RolledBack extends Error {}

export const serializedOnSqlite: MiddlewareHandler = markSafeBeforeSession(async (c, next) => {
  if (dbCapabilities().rowLocks) return next();
  const rolledBack = new RolledBack();
  try {
    await appContext().asyncDb.transaction(async () => {
      await next();
      if (c.error) throw rolledBack;
    });
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
});

async function currencyInTransaction(
  c: Context,
  seen: ReminderWithVehicles,
  use: CurrencyUse
): Promise<string | null> {
  if (use === 'none') return null;
  const { reminder, vehicleIds } = seen;
  const known = currencyAtCheck(c, reminder.userId, vehicleIds[0]);
  if (known) return known;
  const preferences = await repos().preferences.getByUserId(reminder.userId);
  return preferences?.currencyUnit ?? DEFAULT_CURRENCY;
}

async function writeOnSqlite<T>(
  c: Context,
  request: LockRequest,
  write: LockedWrite<T>
): Promise<T> {
  if (!inAsyncTransaction()) {
    throw new Error('A reminder write on SQLite runs inside the route transaction');
  }
  const { seen } = request;
  if (!seen) throw new NotFoundError('Reminder');
  const currency = await currencyInTransaction(c, seen, request.currency);
  return write({ ...seen, currency, scopeHeld: true }, appContext().asyncDb);
}

async function destinationsMayLock(c: Context, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const resolver = await loadResolver(c, vehicleResources(ids));
  return ids.filter(
    (vehicleId) => resolver.can(DESTINATION_PERMISSION, { kind: 'vehicle', vehicleId }).allow
  );
}

async function useLockedGrants(c: Context, rows: LockedRows, cars: string[]): Promise<void> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  if (actor?.userId === userId) {
    primeRequestResolver(c, actor, rows.grantRows, cars);
  } else {
    c.set('resolver', await loadingResolverFor(userId));
  }
  await loadResolver(c, vehicleResources([...cars, ...rows.vehicleIds]));
}

async function writeOnPostgres<T>(
  c: Context,
  request: LockRequest,
  write: LockedWrite<T>
): Promise<T> {
  const { seen } = request;
  if (!seen) throw new NotFoundError('Reminder');
  const ownerId = seen.reminder.userId;
  const destinations = await destinationsMayLock(c, request.destinations ?? []);
  const cars = [...new Set([...seen.vehicleIds, ...destinations])].sort();
  const grantCars = [...new Set([...cars, ...(request.destinations ?? [])])];
  return appContext().asyncDb.transaction(async (tx) => {
    const rows = await repos().reminders.lockForWrite({
      id: seen.reminder.id,
      cars,
      currencyOwner: request.currency === 'locked' ? ownerId : undefined,
      withCurrency: request.currency !== 'none',
      grants: snapshotUnion(c.get('user').id, grantCars),
    });
    if (!rows) throw new NotFoundError('Reminder');
    await useLockedGrants(c, rows, grantCars);
    const scopeHeld =
      rows.reminder.userId === ownerId &&
      rows.vehicleIds.every((vehicleId) => cars.includes(vehicleId));
    const { reminder, vehicleIds, currency } = rows;
    return write({ reminder, vehicleIds, currency, scopeHeld }, tx);
  });
}

export function underReminderLocks<T>(
  c: Context,
  request: LockRequest,
  write: LockedWrite<T>
): Promise<T> {
  return dbCapabilities().rowLocks
    ? writeOnPostgres(c, request, write)
    : writeOnSqlite(c, request, write);
}
