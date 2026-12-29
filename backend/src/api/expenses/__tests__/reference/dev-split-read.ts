import { and, eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import { type Expense, expenses } from '../../../../db/schema';
import { NotFoundError, ValidationError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import { authorize, type ResourceOf, withActions } from '../../../../permissions/authorize';
import type { Resource } from '../../../../permissions/resolve';
import { expenseToApi } from '../../../../utils/money';
import { commonSchemas, zValidator } from '../../../../utils/validation';
import {
  assertMaySeeExpense,
  seesFinancials,
  vehicleAccess,
} from '../../../../utils/vehicle-access';
import { memberView } from '../../../drivers/attribution';
import { type SplitGroupInfo, splitActions, splitAuthor } from '../../entry-actions';
import { vehicleResource } from '../../service';

export const DEV_REFERENCE_SHA = '482a6a5173b2fd8bc2e3743b5d8638ed68801a29';

async function getSplitExpense(groupId: string, userId: string): Promise<Expense[]> {
  const siblings = await appContext()
    .asyncDb.select()
    .from(expenses)
    .where(and(eq(expenses.groupId, groupId), eq(expenses.userId, userId)));
  if (siblings.length === 0) throw new NotFoundError('Split expense');
  return siblings;
}

function splitGroupResources(group: SplitGroupInfo): Resource[] {
  const author = splitAuthor(group);
  return group.vehicleIds.map((vehicleId) => vehicleResource(vehicleId, author));
}

const fromSplitGroup: ResourceOf = async (c) => {
  const group = await repos().expenses.getSplitGroupAccessInfo(
    c.req.param('id') ?? '',
    c.get('user').id
  );
  if (!group) throw new NotFoundError('Split expense');
  return splitGroupResources(group);
};

function groupOf(siblings: readonly Expense[]): SplitGroupInfo {
  const first = siblings[0];
  return {
    vehicleIds: [...new Set(siblings.map((leg) => leg.vehicleId))],
    ownerId: first?.userId ?? '',
    authors: [...new Set(siblings.map((leg) => leg.createdBy))],
    sourceType: first?.sourceType ?? null,
    category: first?.category ?? '',
  };
}

function splitView(c: Context, siblings: readonly Expense[], scale: number) {
  const actionsFor = splitActions(c, groupOf(siblings));
  return siblings.map((leg) =>
    withActions(memberView(c, leg.vehicleId, expenseToApi(leg, scale)), actionsFor(leg))
  );
}

export const devSplitReadRoutes = new Hono();
devSplitReadRoutes.use('*', requireAuth);
devSplitReadRoutes.use('*', changeTracker);

devSplitReadRoutes.get(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromSplitGroup),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const groupInfo = await repos().expenses.getSplitGroupAccessInfo(id, user.id);
    if (!groupInfo) throw new NotFoundError('Split expense');
    for (const vehicleId of groupInfo.vehicleIds) {
      const access = await vehicleAccess(c, vehicleId);
      assertMaySeeExpense(seesFinancials(access), groupInfo);
    }

    const scale = await repos().preferences.moneyScale(groupInfo.ownerId);
    const siblings = await getSplitExpense(id, groupInfo.ownerId);
    const first = siblings[0];
    if (!first?.groupId || first.groupTotal == null || !first.splitMethod) {
      throw new ValidationError('Split expense data is invalid');
    }

    return c.json({
      success: true,
      data: {
        siblings: splitView(c, siblings, scale),
        groupId: first.groupId,
        groupTotal: first.groupTotal / scale,
        splitMethod: first.splitMethod,
      },
    });
  }
);
