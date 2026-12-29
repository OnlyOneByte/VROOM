import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { Expense, NewReminder, Reminder } from '../../db/schema';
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
  vehicleEntry,
} from '../../permissions/authorize';
import {
  grantSnapshot,
  loadingResolverFor,
  loadResolver,
  primeRequestResolver,
  snapshotUnionWhere,
  vehicleResources,
} from '../../permissions/grants';
import {
  createLoadingResolver,
  type LoadingResolver,
  type Resource,
} from '../../permissions/resolve';
import { logger } from '../../utils/logger';
import {
  expenseToApi,
  minorUnitScale,
  reminderFromApi,
  reminderToApi,
  reminderWithVehiclesToApi,
} from '../../utils/money';
import { readJsonBody } from '../../utils/request-body';
import { calendarDayIn, isValidTimeZone } from '../../utils/time-zone';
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
import { withMileageDue } from './mileage-due';
import { recurringCostSummary } from './reminder-cost';
import type { NotificationFeedRow, ReminderWithVehicles } from './repository';
import type { ReminderSourceExpenses } from './source-expenses';
import {
  endOfDayIn,
  firstDueOnOrAfter,
  nextDueAfterService,
  type ReminderSchedule,
  reminderTriggerService,
  startOfDayIn,
} from './trigger-service';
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

async function resolveMileageFields(
  data: {
    triggerMode?: string;
    intervalMileage?: number | null;
    lastServiceOdometer?: number | null;
  },
  vehicleIds: string[],
  userId: string
): Promise<{
  intervalMileage: number | null;
  lastServiceOdometer: number | null;
  nextDueOdometer: number | null;
}> {
  if (data.triggerMode !== 'mileage' && data.triggerMode !== 'both') {
    return { intervalMileage: null, lastServiceOdometer: null, nextDueOdometer: null };
  }
  const intervalMileage = data.intervalMileage ?? 0;
  const lastServiceOdometer =
    data.lastServiceOdometer ??
    (await repos().odometer.getCurrentOdometer(vehicleIds[0], userId)) ??
    0;
  return {
    intervalMileage,
    lastServiceOdometer,
    nextDueOdometer: lastServiceOdometer + intervalMileage,
  };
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

async function reminderResources(c: Context): Promise<Resource[]> {
  return resourcesOf(c, await repos().reminders.findByIdWithVehicles(c.req.param('id') ?? ''));
}

function resourcesOf(c: Context, existing: ReminderWithVehicles | null): Resource[] {
  if (!existing) throw new NotFoundError('Reminder');
  const { reminder, vehicleIds } = existing;
  if (vehicleIds.length > 0) {
    return vehicleIds.map((vehicleId) =>
      vehicleEntry(vehicleId, reminder.userId, reminder.createdBy)
    );
  }
  if (reminder.userId !== c.get('user').id) throw new NotFoundError('Reminder');
  return [{ kind: 'account', userId: reminder.userId }];
}

const fromReminder: ResourceOf = reminderResources;

const sourceExpenseLoads = new WeakMap<Context, Promise<ReminderSourceExpenses | null>>();

async function loadSourceExpenses(c: Context): Promise<ReminderSourceExpenses | null> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  const primed = actor?.userId === userId && !c.get('resolver') ? actor : null;
  const loaded = await repos().reminders.findWithSourceExpenses(c.req.param('id') ?? '', (inCars) =>
    snapshotUnionWhere(userId, inCars)
  );
  if (loaded && primed) primeRequestResolver(c, primed, loaded.grantRows, loaded.vehicleIds);
  return loaded;
}

async function resolverReadAfter(c: Context, vehicleIds: string[]): Promise<LoadingResolver> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  const db = appContext().asyncDb;
  const resolver =
    actor?.userId === userId
      ? createLoadingResolver(actor, {
          serverGrants: async (id) => (await grantSnapshot(db, id, [])).server,
          vehiclesFacts: async (id, ids) => (await grantSnapshot(db, id, ids)).vehicles,
          snapshot: (id, ids) => grantSnapshot(db, id, ids),
        })
      : await loadingResolverFor(userId, db);
  await resolver.load(vehicleResources(vehicleIds));
  c.set('resolver', resolver);
  return resolver;
}

async function readableSourceExpenses(c: Context, materialized: Expense[]): Promise<Expense[]> {
  if (materialized.length === 0) return [];
  const resolver = await resolverReadAfter(
    c,
    materialized.map((expense) => expense.vehicleId)
  );
  return materialized.filter((expense) => {
    const vehicle = vehicleResource(expense.vehicleId);
    if (!resolver.can('vehicle.expense.read', vehicle).allow) return false;
    return financialAccessOf(resolver, expense.vehicleId).read || !isFinancialExpense(expense);
  });
}

function reminderWithSourceExpenses(c: Context): Promise<ReminderSourceExpenses | null> {
  const loading = sourceExpenseLoads.get(c) ?? loadSourceExpenses(c);
  sourceExpenseLoads.set(c, loading);
  return loading;
}

const fromReminderReadable: ResourceOf = async (c) => {
  const all = resourcesOf(c, await reminderWithSourceExpenses(c));
  const resolver = await loadResolver(c, all);
  const readable = all.filter((r) => resolver.can('vehicle.reminder.read', r).allow);
  return readable.length > 0 ? readable : all.slice(0, 1);
};

const fromReminderDeletable: ResourceOf = async (c) =>
  exceptOwnArchived(c, await reminderResources(c));

type ReminderScope = {
  reminder: { userId: string; expenseCategory?: string | null };
  vehicleIds: readonly string[];
};

async function mayTouchFinancialReminder(
  c: Context,
  existing: ReminderScope,
  mode: 'read' | 'write'
): Promise<boolean> {
  if (!isFinancialCategory(existing.reminder.expenseCategory)) return true;
  if (existing.reminder.userId === c.get('user').id) return true;
  const resolver = await loadResolver(c, vehicleResources(existing.vehicleIds));
  return (
    existing.vehicleIds.length > 0 &&
    existing.vehicleIds.every((vehicleId) => financialAccessOf(resolver, vehicleId)[mode])
  );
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

const DAY_MS = 86_400_000;
const NOON_MS = 12 * 3_600_000;

export function isSameSubmittedDay(stored: Date, submitted: Date): boolean {
  const submittedTimeOfDay = ((submitted.getTime() % DAY_MS) + DAY_MS) % DAY_MS;
  const submitterOffset = NOON_MS - submittedTimeOfDay;
  const dayOf = (d: Date) => Math.floor((d.getTime() + submitterOffset) / DAY_MS);
  return dayOf(stored) === dayOf(submitted);
}

function isUnchangedDay(
  stored: Date | null,
  submitted: Date | null | undefined,
  timeZone: string | undefined
): boolean {
  if (stored === null || submitted == null) return false;
  if (timeZone) return calendarDayIn(stored, timeZone) === calendarDayIn(submitted, timeZone);
  return isSameSubmittedDay(stored, submitted);
}

function keepStoredDatesOnSameDay<
  T extends { startDate?: Date; endDate?: Date | null; timeZone?: string },
>(update: T, existing: Reminder): T {
  const { startDate, endDate, ...rest } = update;
  const isUnchanged = (stored: Date | null, submitted: Date | null | undefined) =>
    isUnchangedDay(stored, submitted, update.timeZone);
  return {
    ...rest,
    ...(startDate !== undefined && !isUnchanged(existing.startDate, startDate)
      ? { startDate }
      : {}),
    ...(endDate !== undefined && !isUnchanged(existing.endDate, endDate) ? { endDate } : {}),
  } as T;
}

function scheduleZoneAfter(
  existing: Reminder,
  update: { startDate?: Date; timeZone?: string }
): { stored: string | null; merged: string | undefined } {
  const stored = update.startDate !== undefined ? (update.timeZone ?? 'UTC') : existing.timeZone;
  return { stored, merged: stored ?? undefined };
}

type MergedSchedule = ReminderSchedule & { triggerMode: string; endDate?: Date | null };

function scheduleChanged(existing: Reminder, merged: MergedSchedule): boolean {
  const customIntervalChanged =
    merged.frequency === 'custom' &&
    (merged.intervalValue !== existing.intervalValue ||
      merged.intervalUnit !== existing.intervalUnit);
  return (
    merged.startDate.getTime() !== existing.startDate.getTime() ||
    merged.frequency !== existing.frequency ||
    customIntervalChanged ||
    (merged.triggerMode === 'mileage') !== (existing.triggerMode === 'mileage')
  );
}

function rescheduledFields(
  existing: Reminder,
  update: Partial<NewReminder>,
  merged: MergedSchedule,
  timeZone: string | undefined
): Partial<NewReminder> {
  if (merged.triggerMode === 'mileage') return {};
  const resumed = update.isActive === true && !existing.isActive;
  if (!resumed && !scheduleChanged(existing, merged)) return {};
  const now = new Date();
  const firedToday =
    existing.lastTriggeredAt !== null && existing.lastTriggeredAt >= startOfDayIn(now, timeZone);
  const floor = firedToday
    ? new Date(endOfDayIn(now, timeZone).getTime() + 1)
    : startOfDayIn(now, timeZone);
  const nextDueDate = firstDueOnOrAfter(merged, floor, timeZone);
  const ended = merged.endDate != null && nextDueDate > merged.endDate;
  if (ended && resumed) {
    throw new ValidationError('This reminder has passed its end date. Extend it to resume.');
  }
  return ended ? { nextDueDate, isActive: false } : { nextDueDate };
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

routes.post(
  '/:id/mark-serviced',
  triggerRateLimiter,
  zValidator('param', commonSchemas.idParam),
  zValidator('query', timeZoneQuerySchema),
  authorize(fromReminder),
  async (c) => {
    const { id } = c.req.valid('param');
    const timeZone = knownTimeZone(c.req.valid('query').timeZone);

    const existing = await repos().reminders.findByIdWithVehicles(id);
    if (!existing) throw new NotFoundError('Reminder');
    const { reminder, vehicleIds } = existing;
    const { ownerId } = await requireExistingReminderWrite(c, existing);
    await assertMayWriteReminder(c, existing);

    const fields: { lastServiceOdometer?: number; nextDueOdometer?: number; nextDueDate?: Date } =
      {};

    if (reminder.triggerMode === 'mileage' || reminder.triggerMode === 'both') {
      // Shared-vehicle odometer rows are owner-stamped, so reads must use ownerId, not the actor.
      const vehicleId = vehicleIds[0];
      const current = vehicleId
        ? await repos().odometer.getCurrentOdometer(vehicleId, ownerId)
        : null;
      const lastServiceOdometer = current ?? reminder.lastServiceOdometer ?? 0;
      fields.lastServiceOdometer = lastServiceOdometer;
      fields.nextDueOdometer = lastServiceOdometer + (reminder.intervalMileage ?? 0);
    }

    if (
      (reminder.triggerMode === 'time' || reminder.triggerMode === 'both') &&
      reminder.nextDueDate
    ) {
      const nextDue = nextDueAfterService(reminder, reminder.nextDueDate, new Date(), timeZone);
      if (reminder.endDate && nextDue > reminder.endDate) {
        await repos().reminders.deactivate(id, ownerId);
        return c.json({
          success: true,
          data: withoutOwnerIds(
            c,
            reminderToApi(
              { ...reminder, isActive: false },
              await repos().preferences.moneyScale(ownerId)
            )
          ),
        });
      }
      fields.nextDueDate = nextDue;
    }

    const updated = await repos().reminders.markServiced(id, ownerId, fields);
    return c.json({
      success: true,
      data: withoutOwnerIds(
        c,
        reminderToApi(updated, await repos().preferences.moneyScale(ownerId))
      ),
    });
  }
);

routes.get('/notifications', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const unreadOnly = c.req.query('unreadOnly') === 'true';
  const feed = await repos().reminders.findNotificationFeed(user.id, unreadOnly);
  const sharedCars = feed.flatMap((row) =>
    row.reminder && row.reminder.userId !== user.id ? row.vehicleIds : []
  );
  if (sharedCars.length > 0) await loadResolver(c, vehicleResources(new Set(sharedCars)));
  const data = [];
  for (const row of feed) {
    data.push({ ...row.notification, reminderName: await readableReminderName(c, row) });
  }
  return c.json({ success: true, data });
});

async function readableReminderName(c: Context, row: NotificationFeedRow): Promise<string | null> {
  const { reminder, vehicleIds } = row;
  if (!reminder) return null;
  if (reminder.userId === c.get('user').id) return reminder.name;
  const visible = await visibleVehicleIds(c, vehicleIds);
  if (
    visible.length === 0 ||
    !(await mayTouchFinancialReminder(c, { reminder, vehicleIds }, 'read'))
  ) {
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
    const existing = await reminderWithSourceExpenses(c);
    if (!existing) throw new NotFoundError('Reminder');
    const { reminder, ownerCurrency, expenses: materialized } = existing;
    const readable = await readableSourceExpenses(c, materialized);
    const scale = minorUnitScale(ownerCurrency ?? DEFAULT_CURRENCY);
    return c.json({
      success: true,
      data: readable.map((expense) =>
        withoutSplitTotals(
          c,
          reminder.userId,
          memberView(c, expense.vehicleId, expenseToApi(expense, scale))
        )
      ),
    });
  }
);

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateReminderSchema),
  authorize(fromReminder),
  async (c) => {
    const { id } = c.req.valid('param');

    const existing = await repos().reminders.findByIdWithVehicles(id);
    if (!existing) throw new NotFoundError('Reminder');
    const { ownerId } = await requireExistingReminderWrite(c, existing);
    await assertMayWriteReminder(c, existing);
    const { expectedUpdatedAt, ...edits } = c.req.valid('json');
    assertReminderUnchanged(existing.reminder, expectedUpdatedAt);
    const scale = await repos().preferences.moneyScale(ownerId);
    const partialUpdate = reminderFromApi(
      keepStoredDatesOnSameDay(edits, existing.reminder),
      scale
    );

    if (partialUpdate.vehicleIds) {
      await loadResolver(c, vehicleResources(partialUpdate.vehicleIds));
      for (const vehicleId of partialUpdate.vehicleIds) {
        requireCan(c, 'vehicle.reminder.write', vehicleResource(vehicleId));
      }
      const { ownerId: newOwnerId } = await requireReminderVehiclesWrite(
        c,
        partialUpdate.vehicleIds
      );
      if (newOwnerId !== ownerId) {
        throw new ValidationError(
          'A reminder cannot be moved to a vehicle owned by a different user'
        );
      }
    }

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
    if (touchesMileage) {
      const mileage = await resolveMileageFields(merged, merged.vehicleIds, ownerId);
      updateFields.intervalMileage = mileage.intervalMileage;
      updateFields.lastServiceOdometer = mileage.lastServiceOdometer;
      updateFields.nextDueOdometer = mileage.nextDueOdometer;
      if (merged.triggerMode === 'mileage') {
        updateFields.nextDueDate = null;
      } else if (merged.triggerMode === 'time' || merged.triggerMode === 'both') {
        updateFields.nextDueDate = merged.nextDueDate ?? merged.startDate;
      }
    }

    Object.assign(
      updateFields,
      rescheduledFields(existing.reminder, reminderFields, merged, timeZone)
    );

    const result = await repos().preferences.writeAtScale(ownerId, scale, () =>
      repos().reminders.updateWithVehicles(id, ownerId, updateFields, mergedVehicleIds, {
        seen: existing.reminder.updatedAt,
        expected: expectedUpdatedAt,
      })
    );

    return c.json({
      success: true,
      data: memberReminder(
        c,
        reminderWithVehiclesToApi(result, await repos().preferences.moneyScale(ownerId))
      ),
    });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', z.object({ expectedUpdatedAt: expectedUpdatedAtSchema })),
  authorize(fromReminderDeletable),
  async (c) => {
    const { id } = c.req.valid('param');
    const { expectedUpdatedAt } = c.req.valid('query');

    const existing = await repos().reminders.findByIdWithVehicles(id);
    if (!existing) throw new NotFoundError('Reminder');
    const { ownerId } = await requireExistingReminderWrite(c, existing);
    await assertMayWriteReminder(c, existing);
    assertReminderUnchanged(existing.reminder, expectedUpdatedAt);

    // clearSource must run before the delete: a dangling sourceId fails backup validation on restore.
    await repos().reminders.deleteOwned(id, ownerId, expectedUpdatedAt, (tx) =>
      repos().expenses.clearSource('reminder', id, ownerId, tx)
    );
    return c.json({ success: true, message: 'Reminder deleted successfully' });
  }
);

export { routes };
