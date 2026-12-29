import type { Context } from 'hono';
import { appContext, repos } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import type { Expense } from '../../db/schema';
import { AppError, ExpenseChangedError, NotFoundError, ValidationError } from '../../errors';
import { enforce } from '../../permissions/authorize';
import { grantSnapshot, loadingResolverFor, vehicleResources } from '../../permissions/grants';
import { createLoadingResolver, type LoadingResolver } from '../../permissions/resolve';
import {
  accessFrom,
  assertMaySeeExpense,
  assertMayTouchFinancialExpense,
  isFinancialExpense,
  type VehicleAccess,
  writesFinancials,
} from '../../utils/vehicle-access';
import { deleteStoredPhotoObjects, deleteWithPhotos } from '../photos/photo-service';
import { moneyScaleAtCheck } from '../settings/money-scale';
import { type SplitGroupInfo, splitAuthor } from './entry-actions';
import { deleteLockedSplitInOneStatement, type LockedSplitEdit } from './split-repository';
import type { SplitConfig } from './validation';

export async function assertFinancingSourceValid(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  vehicleId: string
): Promise<void> {
  if (sourceType !== 'financing') return;
  const financing = await repos().financing.findByVehicleId(vehicleId);
  if (!financing?.isActive) {
    throw new ValidationError('Vehicle has no active financing');
  }
  if (sourceId !== financing.id) {
    throw new ValidationError('Source ID does not match the active financing record');
  }
}

export async function assertSplitFinancingSourceValid(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  vehicleIds: readonly string[]
): Promise<void> {
  if (sourceType !== 'financing') return;
  for (const vehicleId of vehicleIds) {
    await assertFinancingSourceValid(sourceType, sourceId, vehicleId);
  }
}

const locatedGroups = new WeakMap<Context, SplitGroupInfo>();

export async function locateSplitGroup(c: Context): Promise<SplitGroupInfo> {
  const group = await repos().expenses.getSplitGroupAccessInfo(
    c.req.param('id') ?? '',
    c.get('user').id
  );
  if (!group) throw new NotFoundError('Split expense');
  locatedGroups.set(c, group);
  return group;
}

export function locatedSplitGroup(c: Context): SplitGroupInfo {
  const group = locatedGroups.get(c);
  if (!group) throw new NotFoundError('Split expense');
  return group;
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

export async function writeLockedSplitEdit(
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
  const scale = await moneyScaleAtCheck(c, ownerId, edit.destination[0]);
  const siblings = await repos()
    .preferences.writeAtScale(ownerId, scale, () =>
      repos().expenses.updateSplitExpense(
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

export async function deleteSplitGroup(
  groupId: string,
  ownerId: string,
  carsAtCheck: readonly string[]
): Promise<void> {
  if (!dbCapabilities().oneStatement) {
    const legs = repos().expenses.splitDeleteOnCarsAtCheck(groupId, ownerId, carsAtCheck);
    await deleteWithPhotos(ownerId, legs.photoOwners, legs.deleteRows);
    return;
  }
  const refs = await appContext().asyncDb.transaction((tx) =>
    deleteLockedSplitInOneStatement(tx, groupId, ownerId, carsAtCheck)
  );
  await deleteStoredPhotoObjects(refs, ownerId);
}
