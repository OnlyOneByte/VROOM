import { and, eq, inArray } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import type { AppHandle } from '../../../../db/handle';
import { inAsyncTransaction } from '../../../../db/handle';
import type { Expense, SplitMethod } from '../../../../db/schema';
import { expenses, photos } from '../../../../db/schema';
import {
  AppError,
  DatabaseError,
  ExpenseChangedError,
  NotFoundError,
  ValidationError,
} from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import {
  authorize,
  deferrable,
  enforce,
  type ResourceOf,
  withActions,
} from '../../../../permissions/authorize';
import {
  grantSnapshot,
  loadingResolverFor,
  vehicleResources,
} from '../../../../permissions/grants';
import {
  createLoadingResolver,
  type LoadingResolver,
  type Resource,
} from '../../../../permissions/resolve';
import { logger } from '../../../../utils/logger';
import { expenseToApi } from '../../../../utils/money';
import { readJsonBody } from '../../../../utils/request-body';
import { commonSchemas, zValidator } from '../../../../utils/validation';
import {
  accessFrom,
  assertMaySeeExpense,
  assertMayTouchFinancialExpense,
  carsAtCheck,
  exceptOwnArchived,
  isFinancialExpense,
  rememberCarsAtCheck,
  type VehicleAccess,
  writesFinancials,
} from '../../../../utils/vehicle-access';
import { memberView } from '../../../drivers/attribution';
import { deleteWithPhotos } from '../../../photos/photo-service';
import { type SplitGroupInfo, splitActions, splitAuthor } from '../../entry-actions';
import { requireSplitWriteAccess, splitFromApi, vehicleResource } from '../../service';
import {
  assertSplitFinancingSourceValid,
  locatedSplitGroup,
  locateSplitGroup,
} from '../../split-edit-access';
import {
  expenseSplitService,
  type LockedSplitEdit,
  lockedSplitEditPlan,
  lockedSplitLegsOnCars,
  type SiblingEditPlan,
} from '../../split-repository';
import { nextUpdatedAt } from '../../updated-at';
import { type SplitConfig, splitConfigVehicleIds, updateSplitSchema } from '../../validation';

export const DEV_REFERENCE_COMMIT = '24de9ae11fca';

function formerMemberMarker(legs: readonly Expense[], createdBy: string | null): Date | null {
  if (createdBy !== null) return null;
  return legs.find((leg) => leg.createdByDeletedAt)?.createdByDeletedAt ?? null;
}

async function devUpdateSiblings(
  tx: AppHandle,
  params: {
    groupId: string;
    existing: [Expense, ...Expense[]];
    plan: SiblingEditPlan;
    splitMethod: SplitMethod;
    groupTotal: number;
    createdBy: string | null;
    updatedAt: Date;
  }
): Promise<Expense[]> {
  const [template] = params.existing;

  const groupLegs = (ids: string[]) =>
    and(
      inArray(expenses.id, ids),
      eq(expenses.groupId, params.groupId),
      eq(expenses.userId, template.userId)
    );
  const { updatedAt } = params;
  const legs: Expense[] = [];
  for (const { allocation, match } of params.plan.matches) {
    if (!match) {
      const created = await expenseSplitService.createSiblings(tx, {
        groupId: params.groupId,
        userId: template.userId,
        createdBy: params.createdBy,
        createdByDeletedAt: formerMemberMarker(params.existing, params.createdBy),
        splitMethod: params.splitMethod,
        groupTotal: params.groupTotal,
        allocations: [allocation],
        category: template.category,
        date: template.date,
        tags: template.tags ?? undefined,
        description: template.description ?? undefined,
        sourceType: template.sourceType ?? undefined,
        sourceId: template.sourceId ?? undefined,
        updatedAt,
      });
      legs.push(...created);
      continue;
    }
    const updated = await tx
      .update(expenses)
      .set({
        expenseAmount: allocation.amount,
        groupTotal: params.groupTotal,
        splitMethod: params.splitMethod,
        updatedAt,
      })
      .where(groupLegs([match.id]))
      .returning();
    legs.push(...updated);
  }

  const removedIds = params.plan.removed.map((leg) => leg.id);
  const [survivor] = legs;
  if (removedIds.length > 0 && survivor) {
    await tx
      .update(photos)
      .set({ entityId: survivor.id })
      .where(and(eq(photos.entityType, 'expense'), inArray(photos.entityId, removedIds)));
    await tx.delete(expenses).where(groupLegs(removedIds));
  }

  return legs;
}

async function devUpdateSplitExpense(
  groupId: string,
  data: { splitConfig: SplitConfig; totalAmount?: number },
  userId: string,
  expectedUpdatedAt?: Date,
  authorizeEdit?: (locked: LockedSplitEdit) => Promise<void>
): Promise<Expense[]> {
  const db = appContext().asyncDb;
  const update = async (tx: AppHandle) => {
    const { existing, plan, totalAmount, legTimes } = await lockedSplitEditPlan(tx, {
      groupId,
      data,
      userId,
      expectedUpdatedAt,
      authorizeEdit,
    });
    return devUpdateSiblings(tx, {
      groupId,
      existing,
      plan,
      createdBy: existing[0].createdBy,
      splitMethod: data.splitConfig.method,
      groupTotal: totalAmount,
      updatedAt: nextUpdatedAt(legTimes),
    });
  };
  try {
    return await (inAsyncTransaction() ? update(db) : db.transaction(update));
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error('Failed to update split expense', {
      groupId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DatabaseError('Failed to update split expense', error);
  }
}

async function devDeleteSplitExpense(
  groupId: string,
  userId: string,
  { legIds }: { legIds: readonly string[] }
): Promise<void> {
  const db = appContext().asyncDb;
  try {
    await db.transaction(async (tx) => {
      const siblingIds = [...legIds];
      if (siblingIds.length === 0) throw new NotFoundError('Split expense');
      await tx
        .delete(photos)
        .where(and(eq(photos.entityType, 'expense'), inArray(photos.entityId, siblingIds)));
      await tx
        .delete(expenses)
        .where(and(eq(expenses.groupId, groupId), eq(expenses.userId, userId)));
    });
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    logger.error('Failed to delete split expense', {
      groupId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new DatabaseError('Failed to delete split expense', error);
  }
}

function devSplitDeleteOnCarsAtCheck(groupId: string, userId: string, cars: readonly string[]) {
  let legIds: string[] = [];
  const photoOwners = async () => {
    const legs = await lockedSplitLegsOnCars(appContext().asyncDb, groupId, userId, cars);
    legIds = legs.map((leg) => leg.id);
    return [{ entityType: 'expense', entityIds: legIds }];
  };
  return { photoOwners, deleteRows: () => devDeleteSplitExpense(groupId, userId, { legIds }) };
}

interface LockedShape extends SplitGroupInfo {
  sourceId: string | null;
}

function shapeOf(legs: readonly [Expense, ...Expense[]], ownerId: string): LockedShape {
  const [first] = legs;
  return {
    vehicleIds: [...new Set(legs.map((leg) => leg.vehicleId))],
    ownerId,
    authors: [...new Set(legs.map((leg) => leg.createdBy))],
    sourceType: first.sourceType,
    sourceId: first.sourceId,
    category: first.category,
  };
}

function requireWrite(
  resolver: LoadingResolver,
  vehicleId: string,
  entryCreatedBy: string | null | undefined
): void {
  enforce(
    resolver.can('vehicle.expense.write', { kind: 'vehicle', vehicleId, entryCreatedBy }),
    'Vehicle'
  );
}

function accessesOf(
  resolver: LoadingResolver,
  userId: string,
  vehicleIds: readonly string[]
): { ownerId: string; accesses: VehicleAccess[] } {
  const accesses = [...new Set(vehicleIds)].map((vehicleId) => {
    const access = accessFrom(resolver, vehicleId, userId);
    if (!access) throw new NotFoundError('Vehicle');
    return access;
  });
  const [ownerId, ...otherOwners] = [...new Set(accesses.map((access) => access.ownerId))];
  if (ownerId === undefined || otherOwners.length > 0) {
    throw new ValidationError('A split cannot span vehicles owned by different users');
  }
  return { ownerId, accesses };
}

function refuseUnlessAllowed(
  resolver: LoadingResolver,
  userId: string,
  shape: LockedShape,
  destination: readonly string[]
): void {
  const author = splitAuthor(shape);
  for (const vehicleId of shape.vehicleIds) requireWrite(resolver, vehicleId, author);
  for (const vehicleId of destination) requireWrite(resolver, vehicleId, undefined);
  if (shape.sourceType === 'insurance_term') {
    throw new ValidationError(
      'This split is managed by an insurance term. Edit the term to change how its premium is split.'
    );
  }
  accessesOf(resolver, userId, shape.vehicleIds);
  const target = accessesOf(resolver, userId, destination);
  if (target.ownerId !== shape.ownerId) {
    throw new ValidationError('A split cannot be moved to a vehicle owned by a different user');
  }
  const mayTouch = target.accesses.every(writesFinancials);
  assertMayTouchFinancialExpense(mayTouch, shape.sourceType);
  assertMaySeeExpense(mayTouch, shape);
}

function refuseRemovals(
  resolver: LoadingResolver,
  ownerId: string,
  removed: readonly Expense[]
): void {
  for (const leg of removed) {
    enforce(
      resolver.can('vehicle.expense.delete', {
        kind: 'vehicle',
        vehicleId: leg.vehicleId,
        entryCreatedBy: leg.createdBy ?? ownerId,
      }),
      'Vehicle'
    );
  }
}

function refuseUnlessEveryLegsFinancialsWritable(
  resolver: LoadingResolver,
  userId: string,
  legs: readonly Expense[]
): void {
  for (const leg of legs.filter(isFinancialExpense)) {
    const access = accessFrom(resolver, leg.vehicleId, userId);
    if (!access || !writesFinancials(access)) throw new NotFoundError('Expense');
  }
}

async function resolverUnderLocks(
  c: Context,
  vehicleIds: readonly string[]
): Promise<LoadingResolver> {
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
  return resolver;
}

async function refuseLockedEdit(
  c: Context,
  ownerId: string,
  { legs, removed }: LockedSplitEdit,
  destination: readonly string[]
): Promise<LoadingResolver> {
  const [first, ...rest] = legs;
  if (!first) throw new NotFoundError('Split expense');
  const shape = shapeOf([first, ...rest], ownerId);
  const userId = c.get('user').id;
  const resolver = await resolverUnderLocks(c, [...shape.vehicleIds, ...destination]);
  refuseUnlessAllowed(resolver, userId, shape, destination);
  refuseUnlessEveryLegsFinancialsWritable(resolver, userId, legs);
  refuseRemovals(resolver, ownerId, removed);
  await assertSplitFinancingSourceValid(shape.sourceType, shape.sourceId, destination);
  return resolver;
}

function lockedSplitEdit(c: Context, ownerId: string, destination: readonly string[]) {
  let lockedPermissions: LoadingResolver | undefined;
  return {
    authorize: async (locked: LockedSplitEdit): Promise<void> => {
      try {
        lockedPermissions = await refuseLockedEdit(c, ownerId, locked, destination);
      } catch (error) {
        if (error instanceof AppError) throw new ExpenseChangedError(null);
        throw error;
      }
    },
    viewWithLockedPermissions: (): void => {
      if (lockedPermissions) c.set('resolver', lockedPermissions);
    },
  };
}

type SplitEdit = { splitConfig: SplitConfig; totalAmount?: number };

function withoutStoredVersion(error: unknown): never {
  throw error instanceof ExpenseChangedError ? new ExpenseChangedError(null) : error;
}

async function writeLockedSplitEdit(
  c: Context,
  edit: {
    groupId: string;
    ownerId: string;
    expectedUpdatedAt: Date | undefined;
    destination: readonly string[];
    atScale: (scale: number) => SplitEdit;
  }
): Promise<{ siblings: Expense[]; scale: number }> {
  const { groupId, ownerId, expectedUpdatedAt } = edit;
  const locked = lockedSplitEdit(c, ownerId, edit.destination);
  const scale = await repos().preferences.moneyScale(ownerId);
  const siblings = await repos()
    .preferences.writeAtScale(ownerId, scale, () =>
      devUpdateSplitExpense(
        groupId,
        edit.atScale(scale),
        ownerId,
        expectedUpdatedAt,
        locked.authorize
      )
    )
    .catch(withoutStoredVersion);
  locked.viewWithLockedPermissions();
  return { siblings, scale };
}

const fromSplitBody: ResourceOf = deferrable(
  async (c) => {
    const { splitConfig } = await readJsonBody<{ splitConfig: SplitConfig }>(c);
    return splitConfigVehicleIds(splitConfig).map((vehicleId) => vehicleResource(vehicleId));
  },
  async (c) => {
    try {
      const { splitConfig } = await readJsonBody<{ splitConfig: SplitConfig }>(c);
      return splitConfigVehicleIds(splitConfig);
    } catch {
      return [];
    }
  }
);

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

const fromSplitGroupDeletable: ResourceOf = async (c) =>
  exceptOwnArchived(c, rememberCarsAtCheck(c, (await fromSplitGroup(c)) as Resource[]));

const fromSplitEdit: ResourceOf = async (c) => [
  ...splitGroupResources(await locateSplitGroup(c)),
  ...((await fromSplitBody(c)) as Resource[]),
];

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

export const devSplitRoutes = new Hono();
devSplitRoutes.use('*', requireAuth);
devSplitRoutes.use('*', changeTracker);

devSplitRoutes.put(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateSplitSchema),
  authorize(fromSplitEdit),
  async (c) => {
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');
    const located = locatedSplitGroup(c);
    await requireSplitWriteAccess(c, { method: 'even', vehicleIds: located.vehicleIds });
    const { writesFinancials: mayTouch } = await requireSplitWriteAccess(c, data.splitConfig);
    assertMayTouchFinancialExpense(mayTouch, located.sourceType);
    assertMaySeeExpense(mayTouch, located);
    const { siblings, scale } = await writeLockedSplitEdit(c, {
      groupId: id,
      ownerId: located.ownerId,
      expectedUpdatedAt: data.expectedUpdatedAt,
      destination: splitConfigVehicleIds(data.splitConfig),
      atScale: (atScale) => splitFromApi(data, atScale),
    });
    const first = siblings[0];
    if (!first?.groupId || first.groupTotal == null || !first.splitMethod) {
      throw new ValidationError('Split expense update returned invalid data');
    }

    return c.json({
      success: true,
      data: {
        siblings: splitView(c, siblings, scale),
        groupId: first.groupId,
        groupTotal: first.groupTotal / scale,
        splitMethod: first.splitMethod,
      },
      message: 'Split expense updated successfully',
    });
  }
);

devSplitRoutes.delete(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromSplitGroupDeletable),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const groupInfo = await repos().expenses.getSplitGroupAccessInfo(id, user.id);
    if (!groupInfo) throw new NotFoundError('Split expense');
    const { writesFinancials: mayTouch } = await requireSplitWriteAccess(c, {
      method: 'even',
      vehicleIds: groupInfo.vehicleIds,
    });
    assertMayTouchFinancialExpense(mayTouch, groupInfo.sourceType);
    assertMaySeeExpense(mayTouch, groupInfo);

    const legs = devSplitDeleteOnCarsAtCheck(id, groupInfo.ownerId, carsAtCheck(c));
    await deleteWithPhotos(groupInfo.ownerId, legs.photoOwners, legs.deleteRows);

    return c.json({ success: true, message: 'Split expense deleted successfully' });
  }
);
