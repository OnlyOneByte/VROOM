import { and, asc, eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import type { Expense, Reminder } from '../../../../db/schema';
import { expenses, reminders, reminderVehicles } from '../../../../db/schema';
import { NotFoundError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import { authorize, type ResourceOf, vehicleEntry } from '../../../../permissions/authorize';
import { loadResolver, vehicleResources } from '../../../../permissions/grants';
import type { Resource } from '../../../../permissions/resolve';
import { expenseToApi } from '../../../../utils/money';
import { commonSchemas, zValidator } from '../../../../utils/validation';
import { financialAccessOf, isFinancialExpense } from '../../../../utils/vehicle-access';
import { memberView, withoutSplitTotals } from '../../../drivers/attribution';

export const DEV_REFERENCE_SHA = '5634250e845de4d5a87d5e7c5e894e808528d27a';

const db = () => appContext().asyncDb;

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

async function findBySource(sourceId: string, userId: string): Promise<Expense[]> {
  return db()
    .select()
    .from(expenses)
    .where(
      and(
        eq(expenses.sourceType, 'reminder'),
        eq(expenses.sourceId, sourceId),
        eq(expenses.userId, userId)
      )
    )
    .orderBy(asc(expenses.date));
}

const vehicleResource = (vehicleId: string): Resource => ({ kind: 'vehicle', vehicleId });

async function reminderResources(c: Context): Promise<Resource[]> {
  const existing = await findByIdWithVehicles(c.req.param('id') ?? '');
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

const fromReminderReadable: ResourceOf = async (c) => {
  const all = await reminderResources(c);
  const resolver = await loadResolver(c, all);
  const readable = all.filter((r) => resolver.can('vehicle.reminder.read', r).allow);
  return readable.length > 0 ? readable : all.slice(0, 1);
};

export const devReminderExpenseRoutes = new Hono();
devReminderExpenseRoutes.use('*', requireAuth);
devReminderExpenseRoutes.use('*', changeTracker);

devReminderExpenseRoutes.get(
  '/:id/expenses',
  zValidator('param', commonSchemas.idParam),
  authorize(fromReminderReadable),
  async (c) => {
    const { id } = c.req.valid('param');
    const existing = await findByIdWithVehicles(id);
    if (!existing) throw new NotFoundError('Reminder');
    const materialized = await findBySource(id, existing.reminder.userId);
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
