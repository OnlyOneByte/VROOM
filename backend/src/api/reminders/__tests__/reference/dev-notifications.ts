import { and, desc, eq, type SQL } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import type { Reminder, ReminderNotification } from '../../../../db/schema';
import { reminderNotifications, reminders, reminderVehicles } from '../../../../db/schema';
import { changeTracker, requireAuth } from '../../../../middleware';
import { authorize, ownAccount } from '../../../../permissions/authorize';
import { loadResolver, vehicleResources } from '../../../../permissions/grants';
import type { Resource } from '../../../../permissions/resolve';
import { financialAccessOf, isFinancialCategory } from '../../../../utils/vehicle-access';

export const DEV_REFERENCE_SHA = '9a61b082591c41931041ce0f9417937da9c4def5';

const db = () => appContext().asyncDb;

async function findNotifications(
  userId: string,
  unreadOnly?: boolean
): Promise<ReminderNotification[]> {
  const conditions: SQL[] = [eq(reminderNotifications.userId, userId)];
  if (unreadOnly) {
    conditions.push(eq(reminderNotifications.isRead, false));
  }
  return await db()
    .select()
    .from(reminderNotifications)
    .where(and(...conditions))
    .orderBy(desc(reminderNotifications.createdAt))
    .limit(CONFIG.validation.reminder.notificationsHistoryLimit);
}

async function findByIdWithVehicles(
  id: string
): Promise<{ reminder: Reminder; vehicleIds: string[] } | null> {
  const result = await db().select().from(reminders).where(eq(reminders.id, id)).limit(1);
  const reminder = result[0];
  if (!reminder) return null;
  const rows = await db()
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
  const existing = await findByIdWithVehicles(reminderId);
  if (!existing) return null;
  if (existing.reminder.userId === c.get('user').id) return existing.reminder.name;
  const visible = await visibleVehicleIds(c, existing.vehicleIds);
  if (visible.length === 0 || !(await mayTouchFinancialReminder(c, existing, 'read'))) return null;
  return existing.reminder.name;
}

export const devNotificationRoutes = new Hono();
devNotificationRoutes.use('*', requireAuth);
devNotificationRoutes.use('*', changeTracker);

devNotificationRoutes.get('/notifications', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const unreadOnly = c.req.query('unreadOnly') === 'true';
  const notifications = await findNotifications(user.id, unreadOnly);
  const names = new Map<string, string | null>();
  for (const reminderId of new Set(notifications.flatMap((n) => n.reminderId ?? []))) {
    names.set(reminderId, await readableReminderName(c, reminderId));
  }
  return c.json({
    success: true,
    data: notifications.map((n) => ({ ...n, reminderName: names.get(n.reminderId ?? '') ?? null })),
  });
});
