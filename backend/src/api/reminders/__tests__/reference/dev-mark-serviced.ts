import { repos } from '../../../../app-context';
import { reminderToApi } from '../../../../utils/money';
import { nextDueAfterService } from '../../trigger-service';
import { devFindByIdWithVehicles } from './dev-reminder-reads';
import { DevReminderWrites } from './dev-reminder-writes';

const devWrites = new DevReminderWrites();

export const DEV_MARK_SERVICED_SHA = '635c72280c69aa7d1a16291c08ea5edc6c98b125';

function withoutOwnerIdsFor<T extends object>(actorId: string, value: T): T {
  const shown = value as Record<string, unknown>;
  if (shown['userId'] === actorId) return value;
  if (!('userId' in shown) && !('createdBy' in shown)) return value;
  const { userId: _userId, createdBy: _createdBy, ...rest } = shown;
  return rest as T;
}

export async function devMarkServiced(
  id: string,
  ownerId: string,
  actorId: string,
  timeZone: string | undefined
) {
  const existing = await devFindByIdWithVehicles(id);
  if (!existing) throw new Error(`reference: reminder ${id} is missing`);
  const { reminder, vehicleIds } = existing;

  const fields: { lastServiceOdometer?: number; nextDueOdometer?: number; nextDueDate?: Date } = {};

  if (reminder.triggerMode === 'mileage' || reminder.triggerMode === 'both') {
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
      await devWrites.deactivate(id, ownerId);
      return {
        success: true,
        data: withoutOwnerIdsFor(
          actorId,
          reminderToApi(
            { ...reminder, isActive: false },
            await repos().preferences.moneyScale(ownerId)
          )
        ),
      };
    }
    fields.nextDueDate = nextDue;
  }

  const updated = await devWrites.markServiced(id, ownerId, fields);
  return {
    success: true,
    data: withoutOwnerIdsFor(
      actorId,
      reminderToApi(updated, await repos().preferences.moneyScale(ownerId))
    ),
  };
}
