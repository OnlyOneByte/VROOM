import type { Context } from 'hono';
import { appContext, repos } from '../../app-context';
import type { Expense } from '../../db/schema';
import { AppError, ExpenseChangedError, NotFoundError, ValidationError } from '../../errors';
import { enforce } from '../../permissions/authorize';
import {
  grantSnapshot,
  loadingResolverFor,
  loadResolver,
  vehicleResources,
} from '../../permissions/grants';
import { createLoadingResolver, type LoadingResolver } from '../../permissions/resolve';
import {
  accessFrom,
  assertMaySeeExpense,
  assertMayTouchFinancialExpense,
  isFinancialExpense,
  type VehicleAccess,
  writesFinancials,
} from '../../utils/vehicle-access';
import type { LockedSplitEdit } from './split-service';
import { latestOf } from './updated-at';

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

export interface SplitShape {
  vehicleIds: readonly string[];
  ownerId: string;
  authors: readonly (string | null)[];
  sourceType: string | null;
  sourceId: string | null;
  category: string;
}

const locatedGroups = new WeakMap<Context, SplitShape>();

export async function locateSplitGroup(c: Context): Promise<SplitShape> {
  const group = await repos().expenses.getSplitGroupAccessInfo(
    c.req.param('id') ?? '',
    c.get('user').id
  );
  if (!group) throw new NotFoundError('Split expense');
  locatedGroups.set(c, group);
  return group;
}

export function locatedSplitGroup(c: Context): SplitShape {
  const group = locatedGroups.get(c);
  if (!group) throw new NotFoundError('Split expense');
  return group;
}

function shapeOf(legs: readonly Expense[], ownerId: string): SplitShape {
  const [first] = legs;
  return {
    vehicleIds: [...new Set(legs.map((leg) => leg.vehicleId))],
    ownerId,
    authors: [...new Set(legs.map((leg) => leg.createdBy))],
    sourceType: first?.sourceType ?? null,
    sourceId: first?.sourceId ?? null,
    category: first?.category ?? '',
  };
}

function shapeKey(shape: SplitShape): string {
  return JSON.stringify([
    [...shape.vehicleIds].sort(),
    shape.ownerId,
    shape.authors.map(String).sort(),
    shape.sourceType,
    shape.sourceId,
    shape.category,
  ]);
}

function singleAuthor(shape: SplitShape): string | null {
  const [only, ...others] = shape.authors;
  return others.length === 0 ? (only ?? shape.ownerId) : null;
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
  if (ownerId === undefined) throw new ValidationError('Split has no vehicles');
  if (otherOwners.length > 0) {
    throw new ValidationError('A split cannot span vehicles owned by different users');
  }
  return { ownerId, accesses };
}

function refuseUnlessAllowed(
  resolver: LoadingResolver,
  userId: string,
  shape: SplitShape,
  destination: readonly string[]
): void {
  const author = singleAuthor(shape);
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

export async function refuseSplitMove(c: Context, destination: readonly string[]): Promise<never> {
  const resolver = await loadResolver(c, []);
  refuseUnlessAllowed(resolver, c.get('user').id, locatedSplitGroup(c), destination);
  throw new ValidationError('A split cannot be moved to a vehicle owned by a different user');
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

function writesEveryLegsFinancials(
  resolver: LoadingResolver,
  userId: string,
  legs: readonly Expense[]
): boolean {
  return legs.every((leg) => {
    if (!isFinancialExpense(leg)) return true;
    const access = accessFrom(resolver, leg.vehicleId, userId);
    return access !== null && writesFinancials(access);
  });
}

async function refuseLockedEdit(
  c: Context,
  shape: SplitShape,
  destination: readonly string[],
  removed: readonly Expense[]
): Promise<LoadingResolver> {
  const resolver = await resolverUnderLocks(c, [...shape.vehicleIds, ...destination]);
  refuseUnlessAllowed(resolver, c.get('user').id, shape, destination);
  refuseRemovals(resolver, shape.ownerId, removed);
  await assertSplitFinancingSourceValid(shape.sourceType, shape.sourceId, destination);
  return resolver;
}

export function authorizeLockedEdit(c: Context, destination: readonly string[]) {
  const located = locatedSplitGroup(c);
  return async ({ legs, removed }: LockedSplitEdit): Promise<void> => {
    const changed = new ExpenseChangedError(latestOf(legs.map((leg) => leg.updatedAt)));
    if (legs.length === 0) throw changed;
    const shape = shapeOf(legs, located.ownerId);
    let resolver: LoadingResolver;
    try {
      resolver = await refuseLockedEdit(c, shape, destination, removed);
    } catch (error) {
      if (!(error instanceof AppError) || shapeKey(shape) === shapeKey(located)) throw error;
      throw changed;
    }
    if (!writesEveryLegsFinancials(resolver, c.get('user').id, legs)) throw changed;
  };
}
