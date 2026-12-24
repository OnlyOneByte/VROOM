import { and, desc, eq, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import { reminderNotifications, reminders, reminderVehicles } from '../../../../db/schema';
import { loadResolver, vehicleResources } from '../../../../permissions/grants';
import type { Resource } from '../../../../permissions/resolve';
import { financialAccessOf, isFinancialCategory } from '../../../../utils/vehicle-access';
import type { ReminderWithVehicles } from '../../repository';

export const DEV_REFERENCE_SHA = '635c72280c69aa7d1a16291c08ea5edc6c98b125';

export async function devFindByIdWithVehicles(id: string): Promise<ReminderWithVehicles | null> {
  const db = appContext().asyncDb;
  const result = await db.select().from(reminders).where(eq(reminders.id, id)).limit(1);
  const reminder = result[0];
  if (!reminder) return null;
  const rows = await db
    .select({ vehicleId: reminderVehicles.vehicleId })
    .from(reminderVehicles)
    .where(eq(reminderVehicles.reminderId, id));
  return { reminder, vehicleIds: rows.map((r) => r.vehicleId) };
}

const vehicleResource = (vehicleId: string): Resource => ({ kind: 'vehicle', vehicleId });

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

async function visibleVehicleIds(c: Context, vehicleIds: readonly string[]): Promise<string[]> {
  const resolver = await loadResolver(c, vehicleResources(vehicleIds));
  return vehicleIds.filter(
    (vehicleId) => resolver.can('vehicle.reminder.read', vehicleResource(vehicleId)).allow
  );
}

async function readableReminderName(c: Context, reminderId: string): Promise<string | null> {
  const existing = await devFindByIdWithVehicles(reminderId);
  if (!existing) return null;
  if (existing.reminder.userId === c.get('user').id) return existing.reminder.name;
  const visible = await visibleVehicleIds(c, existing.vehicleIds);
  if (visible.length === 0 || !(await mayTouchFinancialReminder(c, existing, 'read'))) return null;
  return existing.reminder.name;
}

function contextFor(userId: string): Context {
  const store = new Map<string, unknown>([['user', { id: userId }]]);
  return {
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => store.set(key, value),
  } as unknown as Context;
}

export async function devNotificationFeed(userId: string, unreadOnly: boolean) {
  const c = contextFor(userId);
  const notifications = await devFindNotifications(userId, unreadOnly);
  const names = new Map<string, string | null>();
  for (const reminderId of new Set(notifications.map((n) => n.reminderId))) {
    names.set(reminderId, await readableReminderName(c, reminderId));
  }
  return notifications.map((n) => ({ ...n, reminderName: names.get(n.reminderId) ?? null }));
}

export async function devFindNotifications(userId: string, unreadOnly: boolean) {
  const conditions: SQL[] = [eq(reminderNotifications.userId, userId)];
  if (unreadOnly) conditions.push(eq(reminderNotifications.isRead, false));
  return appContext()
    .asyncDb.select()
    .from(reminderNotifications)
    .where(and(...conditions))
    .orderBy(desc(reminderNotifications.createdAt))
    .limit(CONFIG.validation.reminder.notificationsHistoryLimit);
}
