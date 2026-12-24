import type { Context, MiddlewareHandler } from 'hono';
import { appContext, repos } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import { type AppHandle, inAsyncTransaction } from '../../db/handle';
import { ForbiddenError, NotFoundError, ReminderChangedError } from '../../errors';
import { requireCan, routeRuleOf, vehicleEntry } from '../../permissions/authorize';
import {
  builtInRoleId,
  loadResolver,
  primeRequestResolver,
  snapshotUnion,
  vehicleResources,
} from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { DEMO_ROLE_KEY } from '../../permissions/roles';
import type { LockedReminder, ReminderSnapshot } from './reminder-locks';
import type { ReminderWithVehicles } from './repository';

export type LockedWrite<T> = (locked: LockedReminder, tx: AppHandle) => Promise<T>;

export interface LockRequest {
  seen: ReminderSnapshot | undefined;
  destinations?: readonly string[] | undefined;
  needsScale: boolean;
}

const DESTINATION_PERMISSION = 'vehicle.reminder.write';

const checkedReminders = new WeakMap<Context, ReminderSnapshot>();

const DEMO_ROLE_ID = builtInRoleId(DEMO_ROLE_KEY);

export interface WriteCheck {
  needsScale: boolean;
  grants: 'mine' | 'linked';
}

export async function readReminderForWrite(
  c: Context,
  check: WriteCheck
): Promise<ReminderSnapshot> {
  const actorId = c.get('user').id;
  const snapshot = await repos().reminders.readForWrite({
    id: c.req.param('id') ?? '',
    actorId,
    demoRoleId: DEMO_ROLE_ID,
    withCurrency: check.needsScale && !dbCapabilities().rowLocks,
    grants: check.grants === 'mine' ? snapshotUnion(actorId, 'mine') : null,
  });
  if (!snapshot) throw new NotFoundError('Reminder');
  if (check.grants === 'mine') {
    primeRequestResolver(c, snapshot.actor, snapshot.grantRows, 'mine');
  } else {
    const rows = await repos().reminders.grantRows(snapshotUnion(actorId, snapshot.vehicleIds));
    primeRequestResolver(c, snapshot.actor, rows, snapshot.vehicleIds);
  }
  checkedReminders.set(c, snapshot);
  return snapshot;
}

export function checkedReminder(c: Context, id: string): ReminderSnapshot | undefined {
  const seen = checkedReminders.get(c);
  return seen?.reminder.id === id ? seen : undefined;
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

export function requireLocksHeld(locked: LockedReminder): void {
  if (!locked.scopeHeld) throw new ReminderChangedError(null);
}

export function requireCarsHeld(locked: LockedReminder, vehicleIds: readonly string[]): void {
  if (!vehicleIds.every((vehicleId) => locked.holdsCar(vehicleId))) {
    throw new ReminderChangedError(null);
  }
}

class RolledBack extends Error {}

export const serializedOnSqlite: MiddlewareHandler = async (c, next) => {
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
};

function sameCars(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((vehicleId) => right.has(vehicleId));
}

async function writeOnSqlite<T>(request: LockRequest, write: LockedWrite<T>): Promise<T> {
  if (!inAsyncTransaction()) {
    throw new Error('A reminder write on SQLite runs inside the route transaction');
  }
  const { seen } = request;
  if (!seen) throw new NotFoundError('Reminder');
  const { reminder, vehicleIds } = seen;
  const currency = request.needsScale ? seen.currency : null;
  return write(
    { reminder, vehicleIds, currency, scopeHeld: true, holdsCar: () => true },
    appContext().asyncDb
  );
}

async function destinationsMayLock(c: Context, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const resolver = await loadResolver(c, vehicleResources(ids));
  return ids.filter(
    (vehicleId) => resolver.can(DESTINATION_PERMISSION, { kind: 'vehicle', vehicleId }).allow
  );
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
  const held = new Set(cars);
  return appContext().asyncDb.transaction(async (tx) => {
    const rows = await repos().reminders.lockForWrite({
      cars,
      ownerPreferences: { ownerId, strength: request.needsScale ? 'update' : 'key share' },
      read: {
        id: seen.reminder.id,
        actorId: c.get('user').id,
        demoRoleId: DEMO_ROLE_ID,
        withCurrency: request.needsScale,
        grants: snapshotUnion(c.get('user').id, grantCars),
      },
    });
    if (!rows) throw new NotFoundError('Reminder');
    primeRequestResolver(c, rows.actor, rows.grantRows, grantCars);
    await loadResolver(c, vehicleResources([...grantCars, ...rows.vehicleIds]));
    const { reminder, vehicleIds, currency } = rows;
    const scopeHeld = reminder.userId === ownerId && sameCars(vehicleIds, seen.vehicleIds);
    return write(
      { reminder, vehicleIds, currency, scopeHeld, holdsCar: (vehicleId) => held.has(vehicleId) },
      tx
    );
  });
}

export function underReminderLocks<T>(
  c: Context,
  request: LockRequest,
  write: LockedWrite<T>
): Promise<T> {
  return dbCapabilities().rowLocks
    ? writeOnPostgres(c, request, write)
    : writeOnSqlite(request, write);
}
