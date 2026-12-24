import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { AppHandle } from '../../db/handle';
import type { NewReminder, Reminder } from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { ConflictError, NotFoundError, ReminderChangedError, ValidationError } from '../../errors';
import { changeTracker, rateLimiter, requireAuth } from '../../middleware';
import {
  authorize,
  bodyCarIds,
  deferrable,
  ownAccount,
  queryVehicleOrOwnAccount,
  type ResourceOf,
  requireCan,
} from '../../permissions/authorize';
import { loadResolver, vehicleResources } from '../../permissions/grants';
import type { Resolver, Resource } from '../../permissions/resolve';
import { logger } from '../../utils/logger';
import {
  expenseToApi,
  minorUnitScale,
  reminderFromApi,
  reminderToApi,
  reminderWithVehiclesToApi,
} from '../../utils/money';
import { readJsonBody } from '../../utils/request-body';
import { isValidTimeZone } from '../../utils/time-zone';
import { commonSchemas, zValidator } from '../../utils/validation';
import {
  exceptOwnArchived,
  financialAccessOf,
  isFinancialCategory,
  isFinancialExpense,
  vehicleAccess,
  vehiclesAccess,
} from '../../utils/vehicle-access';
import { memberView, withoutOwnerIds, withoutSplitTotals } from '../drivers/attribution';
import { expenseSplitService } from '../expenses/split-service';
import { expectedUpdatedAtSchema } from '../expenses/validation';
import { currencyAtCheck, moneyScaleAtCheck } from '../settings/money-scale';
import { DEFAULT_CURRENCY } from '../settings/repository';
import {
  keepStoredDatesOnSameDay,
  mileageUpdate,
  odometerAtService,
  rescheduledFields,
  resolveMileageFields,
  scheduleZoneAfter,
  serviceSchedule,
} from './edit-fields';
import {
  reminderResources,
  requireLocksHeld,
  requireRoutePermission,
  serializedOnSqlite,
  underReminderLocks,
} from './locked-write';
import { withMileageDue } from './mileage-due';
import { recurringCostSummary } from './reminder-cost';
import type { LockedReminder } from './reminder-locks';
import type { FeedNotification, ReminderWithVehicles } from './repository';
import { reminderTriggerService } from './trigger-service';
import {
  assertMergedReminderValid,
  createReminderSchema,
  updateReminderSchema,
} from './validation';

const routes = new Hono();

function assertReminderUnchanged(existing: Reminder, expected: Date | undefined): void {
  if (expected && expected.getTime() !== existing.updatedAt?.getTime()) {
    throw new ReminderChangedError(existing.updatedAt);
  }
}

function assertSameRequest(
  replay: ReminderWithVehicles,
  createdBy: string | null,
  vehicleIds: string[]
): void {
  const sameCars =
    replay.vehicleIds.length === new Set(vehicleIds).size &&
    vehicleIds.every((id) => replay.vehicleIds.includes(id));
  if (replay.reminder.createdBy !== createdBy || !sameCars) {
    throw new ConflictError('This reminder was already saved');
  }
}

async function requireReminderVehiclesWrite(
  c: Context,
  vehicleIds: readonly string[]
): Promise<{ ownerId: string }> {
  const [ownerId, ...otherOwners] = await vehiclesAccess(c, vehicleIds);
  if (ownerId === undefined) {
    throw new ValidationError('A reminder needs at least one vehicle');
  }
  if (otherOwners.length > 0) {
    throw new ValidationError('A reminder cannot span vehicles owned by different users');
  }
  return { ownerId };
}

async function requireExistingReminderWrite(
  c: Context,
  existing: ReminderWithVehicles
): Promise<{ ownerId: string }> {
  const actingUserId = c.get('user').id;
  const { reminder, vehicleIds } = existing;
  if (vehicleIds.length === 0) {
    if (reminder.userId !== actingUserId) throw new NotFoundError('Reminder');
    return { ownerId: actingUserId };
  }
  const { ownerId } = await requireReminderVehiclesWrite(c, vehicleIds);
  if (ownerId !== reminder.userId) throw new NotFoundError('Reminder');
  return { ownerId };
}

const vehicleResource = (vehicleId: string): Resource => ({ kind: 'vehicle', vehicleId });

const fromQueryVehicle = queryVehicleOrOwnAccount();

const fromBodyVehicles: ResourceOf = deferrable(
  async (c) => (await readJsonBody<{ vehicleIds: string[] }>(c)).vehicleIds.map(vehicleResource),
  (c) => bodyCarIds(c, 'vehicleIds')
);

const seenAtCheck = new WeakMap<Context, ReminderWithVehicles>();

async function reminderAtCheck(c: Context): Promise<ReminderWithVehicles> {
  const existing = await repos().reminders.findByIdWithVehicles(c.req.param('id') ?? '');
  if (!existing) throw new NotFoundError('Reminder');
  seenAtCheck.set(c, existing);
  return existing;
}

function seenAtCheckOf(c: Context, id: string): ReminderWithVehicles | undefined {
  const seen = seenAtCheck.get(c);
  return seen?.reminder.id === id ? seen : undefined;
}

const checkedResources = async (c: Context): Promise<Resource[]> =>
  reminderResources(c, await reminderAtCheck(c));

const myCars = () => 'mine' as const;

const fromReminder: ResourceOf = deferrable(checkedResources, myCars);

const triggerLimitHit = new WeakMap<Context, Response>();

function queryAsValidated(c: Context): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(c.req.queries()).map(([key, values = []]) => [
      key,
      values.length === 1 ? (values[0] as string) : values,
    ])
  );
}

const fromReminderWithinTriggerLimit: ResourceOf = deferrable(async (c) => {
  const limited = await triggerRateLimiter(c, async () => {});
  if (limited) {
    triggerLimitHit.set(c, limited);
    return { kind: 'account', userId: c.get('user').id };
  }
  const malformed =
    !commonSchemas.idParam.safeParse(c.req.param()).success ||
    !timeZoneQuerySchema.safeParse(queryAsValidated(c)).success;
  if (malformed) return { kind: 'account', userId: c.get('user').id };
  return checkedResources(c);
}, myCars);

const answerTriggerLimit: MiddlewareHandler = async (c, next) => {
  const limited = triggerLimitHit.get(c);
  if (limited) return limited;
  await next();
};

const fromReminderReadable: ResourceOf = async (c) => {
  const all = await checkedResources(c);
  const resolver = await loadResolver(c, all);
  const readable = all.filter((r) => resolver.can('vehicle.reminder.read', r).allow);
  return readable.length > 0 ? readable : all.slice(0, 1);
};

const fromReminderDeletable: ResourceOf = deferrable(
  async (c) => exceptOwnArchived(c, await checkedResources(c)),
  myCars
);

const lockedScale = (locked: LockedReminder): number =>
  minorUnitScale(locked.currency ?? DEFAULT_CURRENCY);

type ReminderScope = {
  reminder: { userId: string; expenseCategory?: string | null };
  vehicleIds: readonly string[];
};

function needsFinancialAccess(c: Context, existing: ReminderScope): boolean {
  return (
    isFinancialCategory(existing.reminder.expenseCategory) &&
    existing.reminder.userId !== c.get('user').id
  );
}

function financialReminderAllowed(
  c: Context,
  resolver: Resolver,
  existing: ReminderScope,
  mode: 'read' | 'write'
): boolean {
  if (!needsFinancialAccess(c, existing)) return true;
  return (
    existing.vehicleIds.length > 0 &&
    existing.vehicleIds.every((vehicleId) => financialAccessOf(resolver, vehicleId)[mode])
  );
}

async function mayTouchFinancialReminder(
  c: Context,
  existing: ReminderScope,
  mode: 'read' | 'write'
): Promise<boolean> {
  if (!needsFinancialAccess(c, existing)) return true;
  const resolver = await loadResolver(c, vehicleResources(existing.vehicleIds));
  return financialReminderAllowed(c, resolver, existing, mode);
}

async function assertMayWriteReminder(c: Context, existing: ReminderScope): Promise<void> {
  if (!(await mayTouchFinancialReminder(c, existing, 'write'))) throw new NotFoundError('Reminder');
}

function visibleShare<R extends { expenseAmount: number | null; expenseSplitConfig: unknown }>(
  reminder: R,
  vehicleIds: readonly string[],
  visible: readonly string[]
): R {
  if (visible.length === vehicleIds.length) return reminder;
  const split = reminder.expenseSplitConfig as SplitConfig | null;
  const shown = new Set(visible);
  if (!split || reminder.expenseAmount == null) {
    return { ...reminder, expenseAmount: null, expenseSplitConfig: null };
  }
  const allocations = expenseSplitService
    .computeAllocations(split, reminder.expenseAmount)
    .filter((allocation) => shown.has(allocation.vehicleId));
  return {
    ...reminder,
    expenseAmount: allocations.reduce((sum, allocation) => sum + allocation.amount, 0),
    expenseSplitConfig: { method: 'absolute', allocations },
  };
}

async function visibleVehicleIds(c: Context, vehicleIds: readonly string[]): Promise<string[]> {
  const resolver = await loadResolver(c, vehicleResources(vehicleIds));
  return vehicleIds.filter(
    (vehicleId) => resolver.can('vehicle.reminder.read', vehicleResource(vehicleId)).allow
  );
}

const timeZoneQuerySchema = z.object({ timeZone: z.string().optional() });

function knownTimeZone(zone: string | undefined): string | undefined {
  if (zone === undefined || isValidTimeZone(zone)) return zone;
  logger.warn('Unknown reminder time zone; using server time', { timeZone: zone.slice(0, 64) });
  return undefined;
}

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const triggerRateLimiter = rateLimiter({
  ...CONFIG.rateLimit.trigger,
  keyGenerator: (c) => `trigger:${c.get('user').id}`,
});

// Static segments must be registered before /:id.
routes.post(
  '/trigger',
  zValidator('query', timeZoneQuerySchema),
  authorize(ownAccount),
  triggerRateLimiter,
  async (c) => {
    const user = c.get('user');
    const timeZone = knownTimeZone(c.req.valid('query').timeZone);
    if (timeZone) await repos().reminders.rememberTimeZone(user.id, timeZone);
    const result = await reminderTriggerService.processOverdueReminders(user.id, timeZone);
    const scaleOf = await repos().preferences.moneyScales(
      result.createdExpenses.map((e) => e.userId)
    );
    return c.json({
      success: true,
      data: {
        ...result,
        createdExpenses: result.createdExpenses.map((e) => expenseToApi(e, scaleOf(e.userId))),
      },
    });
  }
);

routes.get('/recurring-cost', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const expenseReminders = await repos().reminders.findByUserId(user.id, { type: 'expense' });
  const summary = recurringCostSummary(expenseReminders.map((r) => r.reminder));
  return c.json({
    success: true,
    data: {
      ...summary,
      monthlyTotal: summary.monthlyTotal / (await repos().preferences.moneyScale(user.id)),
    },
  });
});

async function markServicedLocked(
  c: Context,
  { id, timeZone }: { id: string; timeZone: string | undefined },
  locked: LockedReminder
): Promise<Reminder> {
  const { reminder, vehicleIds } = locked;
  requireRoutePermission(c, reminderResources(c, locked));
  const { ownerId } = await requireExistingReminderWrite(c, locked);
  await assertMayWriteReminder(c, locked);

  requireLocksHeld(locked);
  const schedule = serviceSchedule(reminder, timeZone);
  if (schedule.ends) {
    await repos().reminders.deactivate(id, ownerId);
    return { ...reminder, isActive: false };
  }

  const fields = schedule.nextDueDate ? { nextDueDate: schedule.nextDueDate } : {};
  return repos().reminders.markServiced(
    id,
    ownerId,
    fields,
    odometerAtService(reminder, vehicleIds)
  );
}

routes.post(
  '/:id/mark-serviced',
  serializedOnSqlite,
  authorize(fromReminderWithinTriggerLimit),
  answerTriggerLimit,
  zValidator('param', commonSchemas.idParam),
  zValidator('query', timeZoneQuerySchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const timeZone = knownTimeZone(c.req.valid('query').timeZone);
    const { serviced, scale } = await underReminderLocks(
      c,
      { seen: seenAtCheckOf(c, id), currency: 'read' },
      async (locked) => ({
        serviced: await markServicedLocked(c, { id, timeZone }, locked),
        scale: lockedScale(locked),
      })
    );
    return c.json({ success: true, data: withoutOwnerIds(c, reminderToApi(serviced, scale)) });
  }
);

routes.get('/notifications', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const unreadOnly = c.req.query('unreadOnly') === 'true';
  const feed = await repos().reminders.findNotifications(user.id, unreadOnly);
  const othersCars = feed.flatMap((row) =>
    row.reminder && row.reminder.userId !== user.id ? row.vehicleIds : []
  );
  const resolver =
    othersCars.length > 0 ? await loadResolver(c, vehicleResources(othersCars)) : null;
  return c.json({
    success: true,
    data: feed.map((row) => ({
      ...row.notification,
      reminderName: readableReminderName(c, resolver, row),
    })),
  });
});

function readableReminderName(
  c: Context,
  resolver: Resolver | null,
  { reminder, vehicleIds }: FeedNotification
): string | null {
  if (!reminder) return null;
  if (reminder.userId === c.get('user').id) return reminder.name;
  if (!resolver) return null;
  const visible = vehicleIds.some(
    (vehicleId) => resolver.can('vehicle.reminder.read', vehicleResource(vehicleId)).allow
  );
  if (!visible || !financialReminderAllowed(c, resolver, { reminder, vehicleIds }, 'read')) {
    return null;
  }
  return reminder.name;
}

routes.put(
  '/notifications/:id/read',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    await repos().reminders.markNotificationRead(id, user.id);
    return c.json({ success: true, message: 'Notification marked as read' });
  }
);

routes.post(
  '/',
  zValidator('json', createReminderSchema),
  authorize(fromBodyVehicles),
  async (c) => {
    const user = c.get('user');
    const data = c.req.valid('json');

    const { vehicleIds, timeZone, clientId, ...reminderData } = data;
    const { ownerId } = await requireReminderVehiclesWrite(c, vehicleIds);
    await assertMayWriteReminder(c, {
      reminder: { userId: ownerId, expenseCategory: reminderData.expenseCategory },
      vehicleIds,
    });
    const mileage = await resolveMileageFields(reminderData, vehicleIds, ownerId);
    const currency = currencyAtCheck(c, ownerId, vehicleIds[0]);
    const scale = currency
      ? minorUnitScale(currency)
      : await repos().preferences.moneyScale(ownerId);
    const row = {
      ...reminderFromApi(reminderData, scale),
      userId: ownerId,
      createdBy: ownerId === user.id ? null : user.id,
      clientId: clientId ?? null,
      timeZone: timeZone ?? 'UTC',
      nextDueDate: reminderData.triggerMode === 'mileage' ? null : reminderData.startDate,
      ...mileage,
    };
    const create = async () =>
      (currency &&
        (await repos().reminders.createWithVehiclesIfCurrency(
          row,
          vehicleIds,
          ownerId,
          currency
        ))) ||
      (await repos().preferences.writeAtScale(ownerId, scale, () =>
        repos().reminders.createWithVehicles(row, vehicleIds)
      ));
    let renderScale = scale;
    const result = await create().catch(async (error: unknown) => {
      const replay =
        clientId &&
        (await repos()
          .reminders.findReplay(clientId, ownerId)
          .catch(() => null));
      if (!replay) throw error;
      await assertMayWriteReminder(c, replay);
      assertSameRequest(replay, row.createdBy, vehicleIds);
      renderScale = await repos().preferences.moneyScale(ownerId);
      return replay;
    });

    return c.json(
      {
        success: true,
        data: memberReminder(c, reminderWithVehiclesToApi(result, renderScale)),
      },
      201
    );
  }
);

function memberReminder<T extends { reminder: object }>(c: Context, row: T): T {
  return { ...row, reminder: withoutOwnerIds(c, row.reminder) };
}

routes.get('/', authorize(fromQueryVehicle), async (c) => {
  const user = c.get('user');
  const vehicleId = c.req.query('vehicleId');
  const type = c.req.query('type');
  const isActiveParam = c.req.query('isActive');

  const filters: { vehicleId?: string; type?: string; isActive?: boolean } = {};
  if (vehicleId) filters.vehicleId = vehicleId;
  if (type) filters.type = type;
  if (isActiveParam !== undefined) filters.isActive = isActiveParam === 'true';

  let listUserId = user.id;
  if (vehicleId) {
    const { ownerId } = await vehicleAccess(c, vehicleId);
    listUserId = ownerId;
  }

  const reminders = await repos().reminders.findByUserId(listUserId, filters);
  const visible =
    listUserId === user.id
      ? reminders
      : await Promise.all(
          reminders.map(async (row) => {
            const visibleIds = await visibleVehicleIds(c, row.vehicleIds);
            return {
              reminder: visibleShare(row.reminder, row.vehicleIds, visibleIds),
              vehicleIds: visibleIds,
              seen: await mayTouchFinancialReminder(c, row, 'read'),
            };
          })
        ).then((rows) => rows.filter((row) => row.seen).map(({ seen: _seen, ...row }) => row));
  const scale = await moneyScaleAtCheck(c, listUserId, vehicleId);
  const fullVehicleIds = new Map(reminders.map((row) => [row.reminder.id, row.vehicleIds]));
  const withDue = await withMileageDue(visible, fullVehicleIds, user.id);
  return c.json({
    success: true,
    data: withDue.map((r) => memberReminder(c, reminderWithVehiclesToApi(r, scale))),
  });
});

routes.get(
  '/:id/expenses',
  zValidator('param', commonSchemas.idParam),
  authorize(fromReminderReadable),
  async (c) => {
    const { id } = c.req.valid('param');
    const existing = await repos().reminders.findByIdWithVehicles(id);
    if (!existing) throw new NotFoundError('Reminder');
    const materialized = await repos().expenses.findBySource(
      'reminder',
      id,
      existing.reminder.userId
    );
    const resolver = await loadResolver(
      c,
      vehicleResources(materialized.map((expense) => expense.vehicleId))
    );
    const readable = materialized.filter((expense) => {
      const vehicle = vehicleResource(expense.vehicleId);
      if (!resolver.can('vehicle.expense.read', vehicle).allow) return false;
      return financialAccessOf(resolver, expense.vehicleId).read || !isFinancialExpense(expense);
    });
    const scale = await repos().preferences.moneyScale(existing.reminder.userId);
    return c.json({
      success: true,
      data: readable.map((expense) =>
        withoutSplitTotals(
          c,
          existing.reminder.userId,
          memberView(c, expense.vehicleId, expenseToApi(expense, scale))
        )
      ),
    });
  }
);

type ReminderEditBody = z.infer<typeof updateReminderSchema>;

async function requireMoveWithinOwner(
  c: Context,
  vehicleIds: string[],
  ownerId: string
): Promise<void> {
  await loadResolver(c, vehicleResources(vehicleIds));
  for (const vehicleId of vehicleIds) {
    requireCan(c, 'vehicle.reminder.write', vehicleResource(vehicleId));
  }
  const { ownerId: newOwnerId } = await requireReminderVehiclesWrite(c, vehicleIds);
  if (newOwnerId !== ownerId) {
    throw new ValidationError('A reminder cannot be moved to a vehicle owned by a different user');
  }
}

async function editReminder(
  c: Context,
  body: ReminderEditBody,
  locked: LockedReminder
): Promise<ReminderWithVehicles> {
  const { id } = locked.reminder;
  const existing = { reminder: locked.reminder, vehicleIds: locked.vehicleIds };
  requireRoutePermission(c, reminderResources(c, existing));
  const { ownerId } = await requireExistingReminderWrite(c, existing);
  await assertMayWriteReminder(c, existing);
  const { expectedUpdatedAt, ...edits } = body;
  assertReminderUnchanged(existing.reminder, expectedUpdatedAt);
  const partialUpdate = reminderFromApi(
    keepStoredDatesOnSameDay(edits, existing.reminder),
    lockedScale(locked)
  );

  if (partialUpdate.vehicleIds) await requireMoveWithinOwner(c, partialUpdate.vehicleIds, ownerId);

  const scheduleZone = scheduleZoneAfter(existing.reminder, partialUpdate);
  const merged = {
    ...existing.reminder,
    ...partialUpdate,
    timeZone: scheduleZone.merged,
    vehicleIds: partialUpdate.vehicleIds ?? existing.vehicleIds,
  };
  await assertMayWriteReminder(c, { reminder: merged, vehicleIds: merged.vehicleIds });

  assertMergedReminderValid(merged, partialUpdate);

  const { vehicleIds: mergedVehicleIds, timeZone, ...reminderFields } = partialUpdate;
  const updateFields: Partial<NewReminder> = {
    ...reminderFields,
    timeZone: scheduleZone.stored,
  };

  const touchesMileage =
    reminderFields.triggerMode !== undefined ||
    reminderFields.intervalMileage !== undefined ||
    reminderFields.lastServiceOdometer !== undefined;
  const mileage: Awaited<ReturnType<typeof mileageUpdate>> = touchesMileage
    ? await mileageUpdate(merged, ownerId)
    : { fields: {} };
  Object.assign(updateFields, mileage.fields);

  Object.assign(
    updateFields,
    rescheduledFields(existing.reminder, reminderFields, merged, timeZone)
  );

  requireLocksHeld(locked);
  return repos().reminders.updateWithVehiclesInOpenTransaction(
    {
      id,
      ownerId,
      fields: updateFields,
      vehicleIds: mergedVehicleIds,
      storedVehicleIds: existing.vehicleIds,
      odometerAtSave: mileage.odometerAtSave,
    },
    { seen: existing.reminder.updatedAt, expected: expectedUpdatedAt }
  );
}

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateReminderSchema),
  serializedOnSqlite,
  authorize(fromReminder),
  async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const { saved, scale } = await underReminderLocks(
      c,
      { seen: seenAtCheckOf(c, id), destinations: body.vehicleIds, currency: 'locked' },
      async (locked) => ({ saved: await editReminder(c, body, locked), scale: lockedScale(locked) })
    );
    return c.json({
      success: true,
      data: memberReminder(c, reminderWithVehiclesToApi(saved, scale)),
    });
  }
);

async function deleteReminder(
  c: Context,
  expectedUpdatedAt: Date | undefined,
  locked: LockedReminder,
  tx: AppHandle
): Promise<void> {
  const { id } = locked.reminder;
  requireRoutePermission(c, await exceptOwnArchived(c, reminderResources(c, locked)));
  const { ownerId } = await requireExistingReminderWrite(c, locked);
  await assertMayWriteReminder(c, locked);
  assertReminderUnchanged(locked.reminder, expectedUpdatedAt);

  requireLocksHeld(locked);
  // clearSource must run before the delete: a dangling sourceId fails backup validation on restore.
  await repos().expenses.clearSource('reminder', id, ownerId, tx);
  await repos().reminders.deleteOwnedInOpenTransaction(id, ownerId, expectedUpdatedAt);
}

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', z.object({ expectedUpdatedAt: expectedUpdatedAtSchema })),
  serializedOnSqlite,
  authorize(fromReminderDeletable),
  async (c) => {
    const { id } = c.req.valid('param');
    const { expectedUpdatedAt } = c.req.valid('query');
    await underReminderLocks(c, { seen: seenAtCheckOf(c, id), currency: 'none' }, (locked, tx) =>
      deleteReminder(c, expectedUpdatedAt, locked, tx)
    );
    return c.json({ success: true, message: 'Reminder deleted successfully' });
  }
);

export { routes };
