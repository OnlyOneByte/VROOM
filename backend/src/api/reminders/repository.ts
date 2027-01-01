import { createId } from '@paralleldrive/cuid2';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { CONFIG } from '../../config';
import {
  aliasedColumns,
  decodeAliased,
  insertSelect,
  jsonAggregate,
  jsonTuple,
  rawAll,
  rawJsonValue,
  typedParam,
} from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import { carChangedHands, ownsCar, ownsCars, rowLock } from '../../db/row-locks';
import type {
  Expense,
  NewReminder,
  NewReminderNotification,
  Reminder,
  ReminderNotification,
} from '../../db/schema';
import {
  expenses,
  reminderNotifications,
  reminders,
  reminderVehicles,
  userPreferences,
  users,
  vehicles,
} from '../../db/schema';
import {
  ConflictError,
  DatabaseError,
  isUniqueConstraintError,
  NotFoundError,
  ReminderChangedError,
} from '../../errors';
import type { MemberRow } from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { BaseRepository } from '../../utils/repository';
import { nextUpdatedAt } from '../expenses/updated-at';
import { ownerCurrencyIs } from '../settings/repository';
import { claimAndNotify, type PeriodClaim } from './claim-and-notify';
import { type ClaimExpectation, claimUnchanged } from './claim-expectation';
import { recipientRowsQuery } from './recipients';
import { absoluteTotalAfterPrune, pruneVehicleFromSplitConfig } from './split-config-helpers';

export interface ReminderWithVehicles {
  reminder: Reminder;
  vehicleIds: string[];
}

export interface ReminderSourceExpenses {
  reminder: Reminder;
  ownerCurrency: string | null;
  expenses: Expense[];
}

export interface NotificationFeedRow {
  notification: ReminderNotification;
  reminder: { userId: string; name: string; expenseCategory: string | null } | null;
  vehicleIds: string[];
}

interface ReminderFilters {
  vehicleId?: string;
  type?: string;
  isActive?: boolean;
}

const linkedCar = (archived: boolean) =>
  sql`exists (select 1 from ${reminderVehicles} inner join ${vehicles} on ${eq(vehicles.id, reminderVehicles.vehicleId)} where ${and(eq(reminderVehicles.reminderId, reminders.id), archived ? isNotNull(vehicles.archivedAt) : isNull(vehicles.archivedAt))})`;

const onlyArchivedCars = sql`(${linkedCar(true)} and not ${linkedCar(false)})`;

export const notPausedByArchive = sql`not ${onlyArchivedCars}`;

export const mileageTracking = (userId: string) =>
  and(
    eq(reminders.userId, userId),
    eq(reminders.isActive, true),
    ne(reminders.triggerMode, 'time'),
    isNotNull(reminders.nextDueOdometer),
    notPausedByArchive
  );

export const hasMileageTracking = (userId: string) =>
  sql`exists (select 1 from ${reminders} where ${mileageTracking(userId)})`;

const linkedVehicleIds = sql<unknown>`(select ${jsonAggregate(reminderVehicles.vehicleId)} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, reminders.id)})`;

const withVehicles = { reminder: reminders, vehicleIds: linkedVehicleIds };

function linked(rows: Array<{ reminder: Reminder; vehicleIds: unknown }>): ReminderWithVehicles[] {
  return rows.map(({ reminder, vehicleIds }) => ({
    reminder,
    vehicleIds: rawJsonValue<string[]>(vehicleIds) ?? [],
  }));
}

type ClaimedReminder = Pick<Reminder, 'id' | 'type'>;

function locksBeforeClaim(expected: ClaimExpectation): boolean {
  return dbCapabilities().rowLocks && (expected.cars ?? []).length === 0;
}

function carsHeldInOrder(carIds: SQL): SQL {
  return sql`(select count(*) from (select 1 from ${vehicles} where ${vehicles.id} in (${carIds}) order by ${vehicles.id}${rowLock('key share')}) as held_cars) >= 0`;
}

function carsHeldBeforeClaim(reminderId: string, expected: ClaimExpectation): SQL | undefined {
  if (!locksBeforeClaim(expected)) return undefined;
  return carsHeldInOrder(
    sql`select ${reminderVehicles.vehicleId} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, reminderId)}`
  );
}

function bookedCarsHeldBeforeClaim(
  reminder: ClaimedReminder,
  vehicleIds: readonly string[],
  expected: ClaimExpectation
): SQL | undefined {
  const booksOnCars = reminder.type === 'expense' && vehicleIds.length > 0;
  if (!locksBeforeClaim(expected) || !booksOnCars) return undefined;
  return carsHeldInOrder(
    sql.join(
      vehicleIds.map((car) => sql`${car}`),
      sql`, `
    )
  );
}

function logCreateFailure(error: unknown): void {
  if (isUniqueConstraintError(error)) return;
  logger.error('Failed to create reminder with vehicles', {
    error: error instanceof Error ? error.message : String(error),
  });
}

export class ReminderRepository extends BaseRepository<Reminder, NewReminder> {
  constructor(db: AppDb) {
    super(db, reminders);
  }

  private async getVehicleIds(handle: AppHandle, reminderId: string): Promise<string[]> {
    const rows = await handle
      .select({ vehicleId: reminderVehicles.vehicleId })
      .from(reminderVehicles)
      .where(eq(reminderVehicles.reminderId, reminderId));
    return rows.map((r) => r.vehicleId);
  }

  private async insertVehicleJunctions(
    tx: AppHandle,
    link: { reminderId: string; ownerId: string },
    vehicleIds: string[]
  ): Promise<void> {
    for (const vehicleId of vehicleIds) {
      const linked = await rawAll(
        tx,
        sql`${insertSelect(reminderVehicles, { reminderId: link.reminderId, vehicleId }, sql`where ${ownsCar(vehicleId, link.ownerId)}`)} returning 1`
      );
      if (linked.length === 0) throw carChangedHands();
    }
  }

  private async getVehicleIdsForReminders(reminderIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (reminderIds.length === 0) return map;

    const rows = await this.db
      .select({
        reminderId: reminderVehicles.reminderId,
        vehicleId: reminderVehicles.vehicleId,
      })
      .from(reminderVehicles)
      .where(inArray(reminderVehicles.reminderId, reminderIds));

    for (const row of rows) {
      const existing = map.get(row.reminderId) ?? [];
      existing.push(row.vehicleId);
      map.set(row.reminderId, existing);
    }

    return map;
  }

  private async attachVehicleIds(reminderList: Reminder[]): Promise<ReminderWithVehicles[]> {
    const ids = reminderList.map((r) => r.id);
    const vehicleMap = await this.getVehicleIdsForReminders(ids);
    return reminderList.map((reminder) => ({
      reminder,
      vehicleIds: vehicleMap.get(reminder.id) ?? [],
    }));
  }

  async findByUserId(userId: string, filters?: ReminderFilters): Promise<ReminderWithVehicles[]> {
    try {
      const conditions: SQL[] = [eq(reminders.userId, userId)];

      if (filters?.type) {
        conditions.push(eq(reminders.type, filters.type));
      }
      if (filters?.isActive !== undefined) {
        conditions.push(eq(reminders.isActive, filters.isActive));
      }

      let reminderList: Reminder[];

      if (filters?.vehicleId) {
        const rows = await this.db
          .select({ reminder: reminders })
          .from(reminders)
          .innerJoin(reminderVehicles, eq(reminders.id, reminderVehicles.reminderId))
          .where(and(...conditions, eq(reminderVehicles.vehicleId, filters.vehicleId)));
        reminderList = rows.map((r) => r.reminder);
      } else {
        reminderList = await this.db
          .select()
          .from(reminders)
          .where(and(...conditions));
      }

      return this.attachVehicleIds(reminderList);
    } catch (error) {
      logger.error('Failed to find reminders for user', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find reminders for user', error);
    }
  }

  async findByIdAndUserId(id: string, userId: string): Promise<ReminderWithVehicles | null> {
    const result = await this.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)))
      .limit(1);

    const reminder = result[0];
    if (!reminder) return null;

    const vehicleIds = await this.getVehicleIds(this.db, id);
    return { reminder, vehicleIds };
  }

  // Unscoped by user: callers must authorize against the returned vehicleIds.
  async findByIdWithVehicles(id: string): Promise<ReminderWithVehicles | null> {
    const result = await this.db.select().from(reminders).where(eq(reminders.id, id)).limit(1);
    const reminder = result[0];
    if (!reminder) return null;
    const vehicleIds = await this.getVehicleIds(this.db, id);
    return { reminder, vehicleIds };
  }

  async findWithSourceExpensesUnscoped(id: string): Promise<ReminderSourceExpenses | null> {
    const ownerCurrency = sql<
      string | null
    >`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, reminders.userId)})`;
    const linked = and(
      eq(expenses.sourceType, 'reminder'),
      eq(expenses.sourceId, id),
      eq(expenses.userId, reminders.userId)
    );
    const rows = await this.db
      .select({ reminder: reminders, ownerCurrency, expense: expenses })
      .from(reminders)
      .leftJoin(expenses, linked)
      .where(eq(reminders.id, id))
      .orderBy(
        asc(expenses.date),
        sql`${expenses.createdAt} is not null`,
        asc(expenses.createdAt),
        asc(expenses.id)
      );
    const first = rows[0];
    if (!first) return null;
    return {
      reminder: first.reminder,
      ownerCurrency: first.ownerCurrency,
      expenses: rows.flatMap((row) => (row.expense ? [row.expense] : [])),
    };
  }

  async findReplay(clientId: string, userId: string): Promise<ReminderWithVehicles | null> {
    const [reminder] = await this.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.clientId, clientId), eq(reminders.userId, userId)))
      .limit(1);
    if (!reminder) return null;
    return { reminder, vehicleIds: await this.getVehicleIds(this.db, reminder.id) };
  }

  async findDueOnlyOn(vehicleId: string, dueBy: Date): Promise<Reminder[]> {
    const otherLiveCar = sql`exists (select 1 from ${reminderVehicles} inner join ${vehicles} on ${eq(vehicles.id, reminderVehicles.vehicleId)} where ${and(eq(reminderVehicles.reminderId, reminders.id), ne(vehicles.id, vehicleId), isNull(vehicles.archivedAt))})`;
    const rows = await this.db
      .select({ reminder: reminders })
      .from(reminders)
      .innerJoin(reminderVehicles, eq(reminders.id, reminderVehicles.reminderId))
      .where(
        and(
          eq(reminderVehicles.vehicleId, vehicleId),
          eq(reminders.isActive, true),
          lte(reminders.nextDueDate, dueBy),
          sql`not ${otherLiveCar}`
        )
      );
    return rows.map((row) => row.reminder);
  }

  async findTriggerable(
    userId: string,
    now: Date
  ): Promise<{
    overdue: ReminderWithVehicles[];
    mileage: ReminderWithVehicles[];
    memberRows: MemberRow[];
  }> {
    const overdue = and(
      eq(reminders.userId, userId),
      eq(reminders.isActive, true),
      lte(reminders.nextDueDate, now),
      notPausedByArchive
    ) as SQL;
    const mileage = mileageTracking(userId) as SQL;
    const flag = (condition: SQL) => sql<number>`case when ${condition} then 1 else 0 end`;
    const overdueCars = sql`(select ${reminderVehicles.vehicleId} from ${reminderVehicles} where ${reminderVehicles.reminderId} in (select ${reminders.id} from ${reminders} where ${overdue}))`;
    const memberRows = recipientRowsQuery(userId, overdueCars);
    const tuple = jsonTuple(['k', 'a', 'b', 'c', 'd', 'e'].map((c) => sql.raw(`m.${c}`)));
    const access = sql<unknown>`(select ${jsonAggregate(tuple)} from (${memberRows}) m)`;
    try {
      const rows = await this.db
        .select({ ...withVehicles, overdue: flag(overdue), mileage: flag(mileage), access })
        .from(reminders)
        .where(or(overdue, mileage));
      const tuples = rawJsonValue<Array<Array<string | null>>>(rows[0]?.access) ?? [];
      return {
        overdue: linked(rows.filter((row) => Number(row.overdue) === 1)),
        mileage: linked(rows.filter((row) => Number(row.mileage) === 1)),
        memberRows: tuples.map(([k, a, b, c, d, e]) => ({
          k: String(k),
          a: a ?? null,
          b: b ?? null,
          c: c ?? null,
          d: d ?? null,
          e: e ?? null,
        })),
      };
    } catch (error) {
      logger.error('Failed to find overdue reminders', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find overdue reminders', error);
    }
  }

  async findDueOwners(dueBy: Date): Promise<Array<{ userId: string; timeZone: string | null }>> {
    return this.db
      .selectDistinct({ userId: reminders.userId, timeZone: users.timeZone })
      .from(reminders)
      .innerJoin(users, eq(users.id, reminders.userId))
      .where(
        and(
          eq(reminders.isActive, true),
          lte(reminders.nextDueDate, dueBy),
          isNull(users.disabledAt),
          notPausedByArchive
        )
      )
      .orderBy(reminders.userId);
  }

  async rememberTimeZone(userId: string, timeZone: string): Promise<void> {
    await this.db
      .update(users)
      .set({ timeZone })
      .where(and(eq(users.id, userId), or(isNull(users.timeZone), ne(users.timeZone, timeZone))));
  }

  async findMileageTracking(userId: string): Promise<ReminderWithVehicles[]> {
    try {
      return linked(
        await this.db.select(withVehicles).from(reminders).where(mileageTracking(userId))
      );
    } catch (error) {
      logger.error('Failed to find mileage-tracking reminders', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find mileage-tracking reminders', error);
    }
  }

  async createMileageNotification(
    reminderId: string,
    userId: string,
    dueOdometer: number
  ): Promise<ReminderNotification | null> {
    try {
      const [created] = await this.db
        .insert(reminderNotifications)
        .values({ reminderId, userId, dueDate: null, dueOdometer, isRead: false })
        .onConflictDoNothing()
        .returning();
      return created ?? null;
    } catch (error) {
      throw new DatabaseError('Failed to create mileage notification', error);
    }
  }

  async createWithVehiclesIfCurrency(
    data: NewReminder,
    vehicleIds: string[],
    ownerId: string,
    currency: string
  ): Promise<ReminderWithVehicles | null> {
    if (!dbCapabilities().oneStatement || vehicleIds.length === 0) return null;
    const reminderId = data.id ?? createId();
    const insertReminder = insertSelect(
      reminders,
      { ...data, id: reminderId },
      sql`from ${users} where ${and(eq(users.id, ownerId), ownerCurrencyIs(ownerId, currency), ownsCars(vehicleIds, ownerId))}`
    );
    const created = sql.identifier('created_reminder');
    const cars = sql.join(
      vehicleIds.map((id) => sql`(${typedParam(id, 'text')})`),
      sql`, `
    );
    try {
      const rows = await rawAll<Record<string, unknown>>(
        this.db,
        sql`with ${created} as (${insertReminder} returning ${aliasedColumns(reminders, 'r')}), links as (insert into ${reminderVehicles} (reminder_id, vehicle_id) select ${typedParam(reminderId, 'text')}, cars.vehicle_id from ${created} cross join (values ${cars}) as cars(vehicle_id) returning 1) select * from ${created}`
      );
      const row = rows[0];
      return row ? { reminder: decodeAliased<Reminder>(reminders, row, 'r'), vehicleIds } : null;
    } catch (error) {
      logCreateFailure(error);
      throw new DatabaseError('Failed to create reminder with vehicles', error);
    }
  }

  async createWithVehicles(data: NewReminder, vehicleIds: string[]): Promise<ReminderWithVehicles> {
    try {
      return await this.db.transaction(async (tx) => {
        const [reminder] = await tx.insert(reminders).values(data).returning();
        if (!reminder) throw new Error('Reminder insert returned no row');
        await this.insertVehicleJunctions(
          tx,
          { reminderId: reminder.id, ownerId: reminder.userId },
          vehicleIds
        );
        return { reminder, vehicleIds };
      });
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ConflictError) throw error;
      logCreateFailure(error);
      throw new DatabaseError('Failed to create reminder with vehicles', error);
    }
  }

  async updateWithVehicles(
    id: string,
    userId: string,
    data: Partial<NewReminder>,
    vehicleIds?: string[],
    version: { seen: Date | null; expected?: Date | undefined } = { seen: null }
  ): Promise<ReminderWithVehicles> {
    try {
      return await this.db.transaction(async (tx) => {
        const [reminder] = await tx
          .update(reminders)
          .set({ ...data, updatedAt: nextUpdatedAt([version.seen]) })
          .where(
            and(
              eq(reminders.id, id),
              eq(reminders.userId, userId),
              this.unchangedSince(version.expected),
              vehicleIds && ownsCars(vehicleIds, userId)
            )
          )
          .returning();
        if (!reminder) return this.throwRefusedEdit(id, userId, version.expected, tx);

        if (vehicleIds) {
          await tx.delete(reminderVehicles).where(eq(reminderVehicles.reminderId, id));
          await this.insertVehicleJunctions(tx, { reminderId: id, ownerId: userId }, vehicleIds);
        }

        return { reminder, vehicleIds: vehicleIds ?? (await this.getVehicleIds(tx, id)) };
      });
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ReminderChangedError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      logger.error('Failed to update reminder with vehicles', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to update reminder with vehicles', error);
    }
  }

  async advanceNextDueDate(
    id: string,
    expectedCurrentDueDate: Date,
    nextDueDate: Date
  ): Promise<void> {
    await this.db
      .update(reminders)
      .set({ nextDueDate, updatedAt: new Date() })
      .where(and(eq(reminders.id, id), eq(reminders.nextDueDate, expectedCurrentDueDate)));
  }

  async claimPeriod(
    tx: AppHandle,
    id: string,
    expectedCurrentDueDate: Date,
    nextDueDate: Date,
    lastTriggeredAt: Date,
    expected: ClaimExpectation
  ): Promise<Reminder | null> {
    const [claimed] = await tx
      .update(reminders)
      .set({ nextDueDate, lastTriggeredAt, updatedAt: new Date() })
      .where(
        and(
          eq(reminders.id, id),
          carsHeldBeforeClaim(id, expected),
          eq(reminders.nextDueDate, expectedCurrentDueDate),
          eq(reminders.isActive, true),
          claimUnchanged(expected)
        )
      )
      .returning();
    return claimed ?? null;
  }

  claimAndNotify(
    claim: PeriodClaim,
    owner: NewReminderNotification[],
    members: NewReminderNotification[]
  ) {
    return claimAndNotify(this.db, claim, owner, members);
  }

  async deactivate(id: string, userId: string): Promise<void> {
    await this.db
      .update(reminders)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)));
  }

  async deleteOwned(
    id: string,
    userId: string,
    expected?: Date,
    beforeDelete?: (tx: AppHandle) => Promise<unknown>
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await beforeDelete?.(tx);
      const result = await tx
        .delete(reminders)
        .where(
          and(eq(reminders.id, id), eq(reminders.userId, userId), this.unchangedSince(expected))
        )
        .returning({ id: reminders.id });
      if (result.length > 0) return;
      if (!expected) throw new NotFoundError('Reminder');
      await this.throwChangedOrGone(id, userId, tx);
    });
  }

  private unchangedSince(expected: Date | undefined): SQL | undefined {
    return expected ? eq(reminders.updatedAt, expected) : undefined;
  }

  private async throwChangedOrGone(
    id: string,
    userId: string,
    db: AppHandle = this.db
  ): Promise<never> {
    const [now] = await db
      .select({ updatedAt: reminders.updatedAt })
      .from(reminders)
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)));
    if (!now) throw new NotFoundError('Reminder');
    throw new ReminderChangedError(now.updatedAt);
  }

  private async throwRefusedEdit(
    id: string,
    userId: string,
    expected: Date | undefined,
    db: AppHandle
  ): Promise<never> {
    const [now] = await db
      .select({ updatedAt: reminders.updatedAt })
      .from(reminders)
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)));
    if (!now) throw new NotFoundError('Reminder');
    if (expected && now.updatedAt?.getTime() !== expected.getTime()) {
      throw new ReminderChangedError(now.updatedAt);
    }
    throw carChangedHands();
  }

  async deactivateVehicleless(userId: string): Promise<number> {
    const orphanRows = await this.db
      .select({ id: reminders.id })
      .from(reminders)
      .leftJoin(reminderVehicles, eq(reminders.id, reminderVehicles.reminderId))
      .where(
        and(
          eq(reminders.userId, userId),
          eq(reminders.isActive, true),
          isNull(reminderVehicles.reminderId)
        )
      );
    const ids = orphanRows.map((r) => r.id);
    if (ids.length === 0) return 0;
    await this.db
      .update(reminders)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(reminders.userId, userId), inArray(reminders.id, ids)));
    return ids.length;
  }

  // Split JSON is not FK-managed: the vehicle delete does not prune it, so this must be called explicitly.
  async pruneSplitConfigsForDeletedVehicle(
    userId: string,
    deletedVehicleId: string
  ): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: reminders.id, expenseSplitConfig: reminders.expenseSplitConfig })
        .from(reminders)
        .where(and(eq(reminders.userId, userId), isNotNull(reminders.expenseSplitConfig)));

      let changed = 0;
      for (const row of rows) {
        const config = row.expenseSplitConfig;
        if (!config) continue;
        const pruned = pruneVehicleFromSplitConfig(config, deletedVehicleId);
        if (pruned === config) continue;
        const absoluteTotal = absoluteTotalAfterPrune(config, deletedVehicleId);
        await tx
          .update(reminders)
          .set({
            expenseSplitConfig: pruned,
            ...(absoluteTotal === null ? {} : { expenseAmount: absoluteTotal }),
            updatedAt: new Date(),
          })
          .where(and(eq(reminders.id, row.id), eq(reminders.userId, userId)));
        changed++;
      }
      return changed;
    });
  }

  async stillDueAt(
    reminder: ClaimedReminder,
    dueOdometer: number,
    expected: ClaimExpectation,
    vehicleIds: readonly string[]
  ): Promise<boolean> {
    const rows = await this.db
      .update(reminders)
      .set({ updatedAt: sql`${reminders.updatedAt}` })
      .where(
        and(
          eq(reminders.id, reminder.id),
          bookedCarsHeldBeforeClaim(reminder, vehicleIds, expected),
          eq(reminders.nextDueOdometer, dueOdometer),
          eq(reminders.isActive, true),
          claimUnchanged(expected)
        )
      )
      .returning({ id: reminders.id });
    return rows.length > 0;
  }

  async rearmMileage(
    id: string,
    userId: string,
    lastServiceOdometer: number,
    nextDueOdometer: number
  ): Promise<void> {
    await this.db
      .update(reminders)
      .set({ lastServiceOdometer, nextDueOdometer, updatedAt: new Date() })
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)));
  }

  async markServiced(
    id: string,
    userId: string,
    fields: {
      lastServiceOdometer?: number;
      nextDueOdometer?: number;
      nextDueDate?: Date | null;
    }
  ): Promise<Reminder> {
    const result = await this.db
      .update(reminders)
      .set({ ...fields, lastTriggeredAt: new Date(), updatedAt: new Date() })
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)))
      .returning();
    const reminder = result[0];
    if (!reminder) throw new NotFoundError('Reminder');
    return reminder;
  }

  async findNotificationFeed(userId: string, unreadOnly?: boolean): Promise<NotificationFeedRow[]> {
    try {
      const conditions: SQL[] = [eq(reminderNotifications.userId, userId)];

      if (unreadOnly) {
        conditions.push(eq(reminderNotifications.isRead, false));
      }

      const rows = await this.db
        .select({
          notification: reminderNotifications,
          reminder: {
            userId: reminders.userId,
            name: reminders.name,
            expenseCategory: reminders.expenseCategory,
          },
          vehicleIds: linkedVehicleIds,
        })
        .from(reminderNotifications)
        .leftJoin(reminders, eq(reminders.id, reminderNotifications.reminderId))
        .where(and(...conditions))
        // Order by createdAt: a null dueDate (mileage notifications) sorts last under DESC.
        .orderBy(desc(reminderNotifications.createdAt), desc(reminderNotifications.id))
        .limit(CONFIG.validation.reminder.notificationsHistoryLimit);
      return rows.map(({ notification, reminder, vehicleIds }) => ({
        notification,
        reminder,
        vehicleIds: rawJsonValue<string[]>(vehicleIds) ?? [],
      }));
    } catch (error) {
      logger.error('Failed to find notifications', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find notifications', error);
    }
  }

  async markNotificationRead(id: string, userId: string): Promise<void> {
    const result = await this.db
      .update(reminderNotifications)
      .set({ isRead: true, updatedAt: new Date() })
      .where(and(eq(reminderNotifications.id, id), eq(reminderNotifications.userId, userId)))
      .returning();

    if (result.length === 0) {
      throw new NotFoundError('Notification');
    }
  }

  async markAllNotificationsRead(userId: string): Promise<number> {
    const marked = await this.db
      .update(reminderNotifications)
      .set({ isRead: true, updatedAt: new Date() })
      .where(and(eq(reminderNotifications.userId, userId), eq(reminderNotifications.isRead, false)))
      .returning({ id: reminderNotifications.id });
    return marked.length;
  }
}
