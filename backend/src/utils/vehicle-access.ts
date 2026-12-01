import { and, eq, inArray, isNull, notInArray, or, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../app-context';
import type { AsyncHandle } from '../db/async-sqlite';
import { sqlFalse } from '../db/dialect';
import { firstRow } from '../db/first-row';
import { expenses, vehicleShares, vehicles } from '../db/schema';
import { NotFoundError } from '../errors';
import { FINANCIAL_READS, resolverFor, vehicleResources } from '../permissions/grants';
import type { Resource } from '../permissions/resolve';

export type VehicleRole = 'owner' | 'member';
export type VehicleAccessMode = 'read' | 'owner';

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

const ROLES_FOR_MODE: Record<VehicleAccessMode, readonly VehicleRole[]> = {
  read: ['owner', 'member'],
  owner: ['owner'],
};

// Authorize against vehicles.userId; vehicle_shares.ownerId is only a list key.
export async function resolveVehicleAccess(
  vehicleId: string,
  userId: string,
  db: AsyncHandle = appContext().asyncDb
): Promise<VehicleAccess | null> {
  const row = await db
    .select({ ownerId: vehicles.userId })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  if (!row) return null;
  const vehicle = { kind: 'vehicle' as const, vehicleId };
  const resolver = await resolverFor(userId, [vehicle], db);
  if (!resolver.can('vehicle.read', vehicle).allow) return null;
  if (row.ownerId === userId) {
    return { role: 'owner', ownerId: row.ownerId, financials: { read: true, write: true } };
  }
  return {
    role: 'member',
    ownerId: row.ownerId,
    financials: financialAccessOf(resolver, vehicleId),
  };
}

export function allowsMode(
  access: VehicleAccess | null,
  mode: VehicleAccessMode
): access is VehicleAccess {
  return access !== null && ROLES_FOR_MODE[mode].includes(access.role);
}

export async function requireVehicleAccess(
  vehicleId: string,
  userId: string,
  mode: VehicleAccessMode,
  db: AsyncHandle = appContext().asyncDb
): Promise<VehicleAccess> {
  const access = await resolveVehicleAccess(vehicleId, userId, db);
  // 404, not 403, so a non-member cannot learn that the vehicle exists.
  if (!allowsMode(access, mode)) throw new NotFoundError('Vehicle');
  return access;
}

export async function requireVehiclesAccess(
  vehicleIds: readonly string[],
  userId: string,
  mode: VehicleAccessMode,
  db: AsyncHandle = appContext().asyncDb
): Promise<Set<string>> {
  const ownerIds = new Set<string>();
  for (const vehicleId of new Set(vehicleIds)) {
    ownerIds.add((await requireVehicleAccess(vehicleId, userId, mode, db)).ownerId);
  }
  return ownerIds;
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
}

async function memberVehicleIds(userId: string, db: AsyncHandle): Promise<string[]> {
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
  db: AsyncHandle = appContext().asyncDb
): Promise<ReadableVehicle[]> {
  const candidates = [
    ...new Set(vehicleIds?.length ? vehicleIds : await memberVehicleIds(userId, db)),
  ];
  if (candidates.length === 0) return [];
  const owners = await db
    .select({ id: vehicles.id, ownerId: vehicles.userId })
    .from(vehicles)
    .where(inArray(vehicles.id, candidates));
  const ownerOf = new Map(owners.map((row) => [row.id, row.ownerId]));
  const resolver = await resolverFor(userId, vehicleResources(candidates), db);
  const readable: ReadableVehicle[] = [];
  for (const vehicleId of candidates) {
    const ownerId = ownerOf.get(vehicleId);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    if (!ownerId || !resolver.can('vehicle.read', vehicle).allow) continue;
    const owner = ownerId === userId;
    const can = (permission: string) => owner || resolver.can(permission, vehicle).allow;
    if (!can('vehicle.expense.read')) continue;
    readable.push({
      vehicleId,
      ownerId,
      hideFinancials: !owner && !financialAccessOf(resolver, vehicleId).read,
      seesTrips: can('vehicle.trip.read'),
      seesDrivers: can('vehicle.driver.record') || can('vehicle.driver_stats.read'),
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
  userId: string
): Promise<{ userId: string; hideFinancials: boolean }> {
  if (!vehicleId) return { userId, hideFinancials: false };
  const access = await requireVehicleAccess(vehicleId, userId, 'read');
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

export function sharedVehicleView<T extends Record<string, unknown>>(vehicle: T): T {
  const { financing: _financing, userId: _userId, ...rest } = vehicle;
  return { ...rest, purchasePrice: null, vin: null } as unknown as T;
}
