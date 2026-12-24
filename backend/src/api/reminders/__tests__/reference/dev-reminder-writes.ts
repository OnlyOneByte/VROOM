import { and, eq, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../../../app-context';
import { insertSelect, rawAll } from '../../../../db/dialect';
import type { AppHandle } from '../../../../db/handle';
import { carChangedHands, ownsCar, ownsCars } from '../../../../db/row-locks';
import type { NewReminder, Reminder } from '../../../../db/schema';
import { reminders, reminderVehicles } from '../../../../db/schema';
import {
  ConflictError,
  DatabaseError,
  NotFoundError,
  ReminderChangedError,
} from '../../../../errors';
import { logger } from '../../../../utils/logger';
import { nextUpdatedAt } from '../../../expenses/updated-at';
import type { ReminderWithVehicles } from '../../repository';

export const DEV_WRITES_SHA = '635c72280c69aa7d1a16291c08ea5edc6c98b125';

export class DevReminderWrites {
  private get db() {
    return appContext().asyncDb;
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
}
