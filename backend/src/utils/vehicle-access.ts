import { and, eq, inArray, isNull, notInArray, or, type SQL, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../app-context';
import { rawAll, sqlFalse } from '../db/dialect';
import { dbCapabilities } from '../db/dialect/active';
import type { AppHandle } from '../db/handle';
import { inAsyncTransaction } from '../db/handle';
import { carChangedHands } from '../db/row-locks';
import { expenses, users, vehicleShares, vehicles } from '../db/schema';
import { NotFoundError, ValidationError } from '../errors';
import {
  FINANCIAL_READS,
  loadingResolverFor,
  loadResolver,
  memberCarsAtCheck,
  vehicleResources,
} from '../permissions/grants';
import type { LoadingResolver, Resource } from '../permissions/resolve';

export const ARCHIVED_CAR_MESSAGE = 'This car is archived. Unarchive it to make changes';

export type VehicleRole = 'owner' | 'member';

export interface VehicleAccess {
  role: VehicleRole;
  ownerId: string;
  financials: { read: boolean; write: boolean };
}

export { FINANCIAL_READS } from '../permissions/grants';

const FINANCIAL_WRITES = ['vehicle.financing.write', 'vehicle.insurance.write'] as const;

export function financialAccessOf(
  resolver: { can: (permission: string, resource: Resource) => { allow: boolean } },
  vehicleId: string
): VehicleAccess['financials'] {
  const vehicle = { kind: 'vehicle' as const, vehicleId };
  const holdsAll = (permissions: readonly string[]) =>
    permissions.every((p) => resolver.can(p, vehicle).allow);
  return { read: holdsAll(FINANCIAL_READS), write: holdsAll(FINANCIAL_WRITES) };
}

// Authorize against vehicles.userId; vehicle_shares.ownerId is only a list key.
export function accessFrom(
  resolver: LoadingResolver,
  vehicleId: string,
  userId: string
): VehicleAccess | null {
  const ownerId = resolver.ownerOf(vehicleId);
  if (!ownerId || !resolver.can('vehicle.read', { kind: 'vehicle', vehicleId }).allow) return null;
  if (ownerId === userId)
    return { role: 'owner', ownerId, financials: { read: true, write: true } };
  return { role: 'member', ownerId, financials: financialAccessOf(resolver, vehicleId) };
}

export async function resolveVehicleAccess(
  vehicleId: string,
  userId: string,
  db: AppHandle = appContext().asyncDb
): Promise<VehicleAccess | null> {
  const resolver = await loadingResolverFor(userId, db);
  await resolver.load([{ kind: 'vehicle', vehicleId }]);
  return accessFrom(resolver, vehicleId, userId);
}

export async function requireVehicleAccess(
  vehicleId: string,
  userId: string,
  db: AppHandle = appContext().asyncDb
): Promise<VehicleAccess> {
  const access = await resolveVehicleAccess(vehicleId, userId, db);
  // 404, not 403, so a non-member cannot learn that the vehicle exists.
  if (!access) throw new NotFoundError('Vehicle');
  return access;
}

export async function vehicleAccess(c: Context, vehicleId: string): Promise<VehicleAccess> {
  const resolver = await loadResolver(c, [{ kind: 'vehicle', vehicleId }]);
  const access = accessFrom(resolver, vehicleId, c.get('user').id);
  if (!access) throw new NotFoundError('Vehicle');
  return access;
}

export async function vehiclesAccess(
  c: Context,
  vehicleIds: readonly string[]
): Promise<Set<string>> {
  const unique = [...new Set(vehicleIds)];
  await loadResolver(c, vehicleResources(unique));
  const ownerIds = new Set<string>();
  for (const vehicleId of unique) ownerIds.add((await vehicleAccess(c, vehicleId)).ownerId);
  return ownerIds;
}

export async function requireVehiclesOwner(
  vehicleIds: readonly string[],
  userId: string,
  db: AppHandle = appContext().asyncDb
): Promise<void> {
  const unique = [...new Set(vehicleIds)];
  if (unique.length === 0) return;
  const owned = and(
    inArray(vehicles.id, unique),
    eq(vehicles.userId, userId),
    isNull(users.disabledAt)
  );
  const read = (lock: SQL) =>
    rawAll<{ id: string; archivedAt: unknown }>(
      db,
      sql`select ${vehicles.id} as id, ${vehicles.archivedAt} as "archivedAt" from ${vehicles} inner join ${users} on ${users.id} = ${vehicles.userId} where ${owned} order by ${vehicles.id}${lock}`
    );
  const rows = await read(sql``);
  if (rows.length !== unique.length) throw new NotFoundError('Vehicle');
  if (rows.some((row) => row.archivedAt != null)) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
  if (!dbCapabilities().rowLocks || !inAsyncTransaction()) return;
  const held = await read(sql` for share of ${vehicles}`);
  if (held.length !== unique.length) throw carChangedHands();
  if (held.some((row) => row.archivedAt != null)) throw new ValidationError(ARCHIVED_CAR_MESSAGE);
}

export function requireVehicleOwner(
  vehicleId: string,
  userId: string,
  db: AppHandle = appContext().asyncDb
): Promise<void> {
  return requireVehiclesOwner([vehicleId], userId, db);
}

export function ownedVehiclesScope(userId: string): SQL {
  return eq(vehicles.userId, userId);
}

export interface ReadableVehicle {
  vehicleId: string;
  ownerId: string;
  hideFinancials: boolean;
  seesTrips: boolean;
  seesDrivers: boolean;
  archived: boolean;
}

async function memberVehicleIds(userId: string, db: AppHandle): Promise<string[]> {
  const [owned, shared] = await Promise.all([
    db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId)),
    db
      .select({ id: vehicleShares.vehicleId })
      .from(vehicleShares)
      .where(and(eq(vehicleShares.sharedWithId, userId), eq(vehicleShares.status, 'accepted'))),
  ]);
  return [...owned, ...shared].map((row) => row.id);
}

export async function readableVehicles(
  userId: string,
  vehicleIds?: readonly string[],
  db: AppHandle = appContext().asyncDb
): Promise<ReadableVehicle[]> {
  const candidates = [
    ...new Set(vehicleIds?.length ? vehicleIds : await memberVehicleIds(userId, db)),
  ];
  if (candidates.length === 0) return [];
  const resolver = await loadingResolverFor(userId, db);
  await resolver.load(vehicleResources(candidates));
  return readableFrom(resolver, candidates, userId);
}

export async function readableVehiclesAtCheck(c: Context): Promise<ReadableVehicle[]> {
  const userId = c.get('user').id;
  const loaded = memberCarsAtCheck(c);
  if (!loaded) return readableVehicles(userId);
  const resolver = await loadResolver(c, vehicleResources(loaded));
  return readableFrom(resolver, loaded, userId);
}

export async function readableVehiclesFor(
  c: Context,
  vehicleIds?: readonly string[],
  includeArchived = false
): Promise<ReadableVehicle[]> {
  const userId = c.get('user').id;
  const explicit = Boolean(vehicleIds?.length);
  const candidates = explicit ? [...new Set(vehicleIds)] : memberCarsAtCheck(c);
  const listed = (readable: ReadableVehicle[]) =>
    explicit || includeArchived ? readable : readable.filter((v) => !v.archived);
  if (!candidates) return listed(await readableVehicles(userId));
  if (candidates.length === 0) return [];
  const resolver = await loadResolver(c, vehicleResources(candidates));
  return listed(readableFrom(resolver, candidates, userId));
}

function readableFrom(
  resolver: LoadingResolver,
  candidates: readonly string[],
  userId: string
): ReadableVehicle[] {
  const readable: ReadableVehicle[] = [];
  for (const vehicleId of candidates) {
    const access = accessFrom(resolver, vehicleId, userId);
    if (!access) continue;
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    const owner = access.role === 'owner';
    const can = (permission: string) => owner || resolver.can(permission, vehicle).allow;
    if (!can('vehicle.expense.read')) continue;
    readable.push({
      vehicleId,
      ownerId: access.ownerId,
      hideFinancials: !access.financials.read,
      seesTrips: can('vehicle.trip.read'),
      seesDrivers: can('vehicle.driver.record') || can('vehicle.driver_stats.read'),
      archived: resolver.archivedOf(vehicleId),
    });
  }
  return readable;
}

export const FINANCIAL_SOURCE_TYPES = ['financing', 'insurance_term'] as const;

export function seesFinancials(access: VehicleAccess): boolean {
  return access.financials.read;
}

export function writesFinancials(access: VehicleAccess): boolean {
  return access.financials.write;
}

export async function resolveExpenseReadScope(
  vehicleId: string | undefined,
  userId: string,
  c?: Context
): Promise<{ userId: string; hideFinancials: boolean }> {
  if (!vehicleId) return { userId, hideFinancials: false };
  const access = c
    ? await vehicleAccess(c, vehicleId)
    : await requireVehicleAccess(vehicleId, userId);
  return { userId: access.ownerId, hideFinancials: !seesFinancials(access) };
}

function isFinancialSource(sourceType: string | null | undefined): boolean {
  return (FINANCIAL_SOURCE_TYPES as readonly (string | null | undefined)[]).includes(sourceType);
}

export const FINANCIAL_CATEGORIES = ['financial'] as const;

export function hiddenFinancialsScope(): SQL {
  return sql`((${isNull(expenses.sourceType)} or ${notInArray(expenses.sourceType, [...FINANCIAL_SOURCE_TYPES])}) and ${notInArray(expenses.category, [...FINANCIAL_CATEGORIES])})`;
}

export function isFinancialCategory(category: string | null | undefined): boolean {
  return (FINANCIAL_CATEGORIES as readonly (string | null | undefined)[]).includes(category);
}

export function isFinancialExpense(expense: { sourceType: string | null; category: string }) {
  return isFinancialSource(expense.sourceType) || isFinancialCategory(expense.category);
}

export function readableExpensesScope(readable: readonly ReadableVehicle[]): SQL {
  if (readable.length === 0) return sqlFalse();
  const pairs = readable.map(
    (v) =>
      and(
        eq(expenses.vehicleId, v.vehicleId),
        eq(expenses.userId, v.ownerId),
        v.hideFinancials ? hiddenFinancialsScope() : undefined
      ) as SQL
  );
  return or(...pairs) as SQL;
}

export function readableVehiclesScope(readable: readonly ReadableVehicle[]): SQL {
  if (readable.length === 0) return sqlFalse();
  return or(
    ...readable.map((v) => and(eq(vehicles.id, v.vehicleId), eq(vehicles.userId, v.ownerId)))
  ) as SQL;
}

export function assertMaySeeExpense(
  seesFinancialRecords: boolean,
  expense: { sourceType: string | null; category: string }
): void {
  if (!seesFinancialRecords && isFinancialExpense(expense)) throw new NotFoundError('Expense');
}

export function assertMayTouchFinancialExpense(
  mayTouchFinancials: boolean,
  ...sourceTypes: (string | null | undefined)[]
): void {
  if (!mayTouchFinancials && sourceTypes.some(isFinancialSource)) {
    throw new NotFoundError('Expense');
  }
}

const carsSeenAtCheck = new WeakMap<Context, string[]>();

export function rememberCarsAtCheck(c: Context, resources: Resource[]): Resource[] {
  carsSeenAtCheck.set(
    c,
    resources.flatMap((resource) => (resource.kind === 'vehicle' ? [resource.vehicleId] : []))
  );
  return resources;
}

export function carsAtCheck(c: Context): string[] {
  return carsSeenAtCheck.get(c) ?? [];
}

export async function exceptOwnArchived(c: Context, all: Resource[]): Promise<Resource[]> {
  const resolver = await loadResolver(c, all);
  const actorId = c.get('user').id;
  const rest = all.filter(
    (r) =>
      !(
        r.kind === 'vehicle' &&
        resolver.archivedOf(r.vehicleId) &&
        resolver.ownerOf(r.vehicleId) === actorId
      )
  );
  return rest.length > 0 ? rest : [{ kind: 'account', userId: actorId }];
}

export function sharedVehicleView<T extends Record<string, unknown>>(vehicle: T): T {
  const { financing: _financing, userId: _userId, ...rest } = vehicle;
  return {
    ...rest,
    purchasePrice: null,
    salePrice: null,
    archiveNote: null,
    vin: null,
  } as unknown as T;
}
