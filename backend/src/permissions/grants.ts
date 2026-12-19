import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../app-context';
import type { AsyncAppDatabase, AsyncHandle, AsyncTransaction } from '../db/async-sqlite';
import {
  aliasedColumns,
  decodeAliased,
  insertionOrder,
  nullColumns,
  rawAll,
  sqlFalse,
} from '../db/dialect';
import { firstRow } from '../db/first-row';
import {
  expenses,
  permissionOverrides,
  roleAssignments,
  rolePermissions,
  roles,
  userPreferences,
  users,
  type Vehicle,
  vehicleDrivers,
  vehicleShares,
  vehicles,
} from '../db/schema';
import { ConflictError, ForbiddenError, ScopeNotLoadedError, ValidationError } from '../errors';
import { PERMISSION_REGISTRY } from './registry';
import {
  type Actor,
  type AsyncGrantSource,
  createLoadingResolver,
  type GrantSnapshot,
  type HeldOverride,
  type HeldRole,
  isDemoActor,
  type LoadingResolver,
  type Resolver,
  type Resource,
  type ScopeGrants,
  type VehicleFacts,
  withImplied,
} from './resolve';
import { DEMO_ROLE_KEY, ROLE_REACH, ROLE_TEMPLATES, type RoleScope } from './roles';

declare module 'hono' {
  interface ContextVariableMap {
    resolver: LoadingResolver;
    actor: Actor;
  }
}

export const ROLE_MANAGE_PERMISSION = 'server.roles.manage';

export function refuseUngrantable(scope: RoleScope, permissions: readonly string[]): void {
  for (const permission of permissions) {
    const descriptor = PERMISSION_REGISTRY.get(permission);
    if (!descriptor) throw new ValidationError(`"${permission}" is not a known permission`);
    if (descriptor.planned) {
      throw new ValidationError(`"${permission}" isn't in use yet and can't be granted`);
    }
    if (!descriptor.grantable) {
      throw new ValidationError(
        `"${permission}" belongs to the vehicle owner and can't be granted`
      );
    }
    if (!ROLE_REACH[scope].includes(descriptor.scope)) {
      throw new ValidationError(`A ${scope} role or override can't hold "${permission}"`);
    }
  }
}

export function refuseUnheld(
  permissions: readonly string[],
  holds: (permission: string) => boolean
): void {
  const missing = permissions.filter((permission) => !holds(permission));
  if (missing.length > 0) {
    throw new ForbiddenError(`You can only grant permissions you hold: ${missing.join(', ')}`);
  }
}

export function builtInRoleId(key: string): string {
  return `builtin_${key}`;
}

const PLANNED_PERMISSIONS = PERMISSION_REGISTRY.list.filter((d) => d.planned).map((d) => d.id);

export async function syncBuiltInRoles(asyncDb: AsyncAppDatabase): Promise<void> {
  await asyncDb.transaction(async (tx) => {
    await tx
      .delete(rolePermissions)
      .where(inArray(rolePermissions.permission, PLANNED_PERMISSIONS));
    await tx
      .update(roles)
      .set({ key: null })
      .where(
        and(
          eq(roles.builtIn, false),
          inArray(
            roles.key,
            ROLE_TEMPLATES.map((template) => template.key)
          )
        )
      );
    for (const template of ROLE_TEMPLATES) {
      const id = builtInRoleId(template.key);
      await tx
        .insert(roles)
        .values({
          id,
          scope: template.scope,
          key: template.key,
          name: template.name,
          builtIn: true,
        })
        .onConflictDoUpdate({ target: roles.id, set: { name: template.name, builtIn: true } });
      await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id));
      await tx
        .insert(rolePermissions)
        .values(template.permissions.map((permission) => ({ roleId: id, permission })));
    }
  });
}

export async function assignServerRole(
  db: AsyncHandle,
  userId: string,
  key: string
): Promise<void> {
  await db
    .insert(roleAssignments)
    .values({ userId, roleId: builtInRoleId(key), scopeId: null })
    .onConflictDoNothing();
}

export const SHARE_LEVELS = ['viewer', 'editor', 'co_owner'] as const;

export function shareRoleId(level: string): string {
  return builtInRoleId((SHARE_LEVELS as readonly string[]).includes(level) ? level : 'viewer');
}

interface ShareGrant {
  vehicleId: string;
  sharedWithId: string;
  level: string;
  grantedBy: string;
}

function shareRoleValues(share: ShareGrant) {
  return {
    userId: share.sharedWithId,
    roleId: shareRoleId(share.level),
    scopeId: share.vehicleId,
    grantedBy: share.grantedBy,
  };
}

function shareRolesWhere(share: ShareGrant, previousLevel?: string): SQL | undefined {
  const replaced = ['editor', 'viewer', ...(previousLevel === 'co_owner' ? ['co_owner'] : [])];
  return and(
    eq(roleAssignments.userId, share.sharedWithId),
    eq(roleAssignments.scopeId, share.vehicleId),
    inArray(roleAssignments.roleId, replaced.map(shareRoleId))
  );
}

export async function grantShareRole(db: AsyncHandle, share: ShareGrant): Promise<void> {
  await db.insert(roleAssignments).values(shareRoleValues(share)).onConflictDoNothing();
}

export async function changeShareRole(
  db: AsyncHandle,
  share: ShareGrant,
  previousLevel?: string
): Promise<void> {
  await db.delete(roleAssignments).where(shareRolesWhere(share, previousLevel));
  await grantShareRole(db, share);
}

const MANAGES_SHARING = 'vehicle.share.manage';

export const FINANCIAL_READS = ['vehicle.financing.read', 'vehicle.insurance.read'] as const;

interface ManagerGuard {
  vehicleId: string | null;
  ownerId: string | null;
  actorId: string;
  targetId: string;
}

export async function refuseOverManager(
  db: AsyncHandle,
  guard: ManagerGuard,
  grants: readonly string[]
): Promise<void> {
  if (!guard.vehicleId || !guard.ownerId || guard.actorId === guard.ownerId) return;
  if (grants.includes(MANAGES_SHARING)) {
    throw new ForbiddenError('Only the owner can let someone manage who has access');
  }
  const vehicle: Resource = { kind: 'vehicle', vehicleId: guard.vehicleId };
  const target = await resolverFor(guard.targetId, [vehicle], db);
  if (target.can(MANAGES_SHARING, vehicle).allow) {
    throw new ForbiddenError(
      'Only the owner can change the access of someone who manages this car'
    );
  }
}

export async function setShownFinancials(
  db: AsyncHandle,
  member: { vehicleId: string; userId: string; setBy: string },
  show: boolean
): Promise<void> {
  await db
    .delete(permissionOverrides)
    .where(
      and(
        overridesWhere(member.userId, 'vehicle', member.vehicleId),
        inArray(permissionOverrides.permission, [...FINANCIAL_READS])
      )
    );
  if (!show) return;
  await db.insert(permissionOverrides).values(
    FINANCIAL_READS.map((permission) => ({
      userId: member.userId,
      scope: 'vehicle' as const,
      scopeId: member.vehicleId,
      permission,
      effect: 'allow' as const,
      setBy: member.setBy,
    }))
  );
}

export async function endVehicleMembership(
  db: AsyncHandle,
  vehicleId: string,
  userId: string
): Promise<void> {
  await db
    .update(vehicleDrivers)
    .set({ archivedAt: new Date() })
    .where(
      and(
        eq(vehicleDrivers.vehicleId, vehicleId),
        eq(vehicleDrivers.userId, userId),
        isNull(vehicleDrivers.archivedAt)
      )
    );
  await db
    .delete(roleAssignments)
    .where(and(eq(roleAssignments.userId, userId), eq(roleAssignments.scopeId, vehicleId)));
  await db
    .delete(permissionOverrides)
    .where(
      and(
        eq(permissionOverrides.userId, userId),
        eq(permissionOverrides.scope, 'vehicle'),
        eq(permissionOverrides.scopeId, vehicleId)
      )
    );
}

const OVERRIDE_COLUMNS = {
  permission: permissionOverrides.permission,
  effect: permissionOverrides.effect,
};

type UserRef = string | SQL;

function serverRolesWhere(userId: UserRef): SQL | undefined {
  return and(
    eq(roleAssignments.userId, userId),
    isNull(roleAssignments.scopeId),
    eq(roles.scope, 'server')
  );
}

function overridesWhere(
  userId: UserRef,
  scope: 'server' | 'vehicle',
  scopeId: string | null
): SQL | undefined {
  return and(
    eq(permissionOverrides.userId, userId),
    eq(permissionOverrides.scope, scope),
    scopeId === null
      ? isNull(permissionOverrides.scopeId)
      : eq(permissionOverrides.scopeId, scopeId)
  );
}

function memberWhere(vehicleId: string, userId: string): SQL | undefined {
  return and(
    eq(vehicleShares.vehicleId, vehicleId),
    eq(vehicleShares.sharedWithId, userId),
    eq(vehicleShares.status, 'accepted')
  );
}

function demoRoleJoin(): SQL | undefined {
  return and(
    eq(roleAssignments.userId, users.id),
    isNull(roleAssignments.scopeId),
    eq(roleAssignments.roleId, builtInRoleId(DEMO_ROLE_KEY))
  );
}

const ACTOR_COLUMNS = { disabledAt: users.disabledAt, demoRole: roleAssignments.id };

function actorQuery(db: AsyncHandle, userId: string) {
  return db
    .select(ACTOR_COLUMNS)
    .from(users)
    .leftJoin(roleAssignments, demoRoleJoin())
    .where(eq(users.id, userId));
}

export async function isVehicleMember(
  db: AsyncHandle,
  vehicleId: string,
  userId: string
): Promise<boolean> {
  const share = await db
    .select({ id: vehicleShares.id })
    .from(vehicleShares)
    .where(memberWhere(vehicleId, userId))
    .then(firstRow);
  return share !== undefined;
}

const HELD_ROLE_COLUMNS = { id: roles.id, key: roles.key, builtIn: roles.builtIn };

async function withPermissions<T extends { id: string; key: string | null; builtIn: boolean }>(
  db: AsyncHandle,
  rows: T[]
): Promise<Array<T & { held: HeldRole }>> {
  if (rows.length === 0) return [];
  const permissions = await db
    .select()
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, [...new Set(rows.map((row) => row.id))]));
  return rows.map((row) => ({
    ...row,
    held: {
      id: row.id,
      permissions: permissions.filter((p) => p.roleId === row.id).map((p) => p.permission),
      builtInDemo: row.builtIn && row.key === DEMO_ROLE_KEY,
    },
  }));
}

async function heldRolesAsync(db: AsyncHandle, where: SQL | undefined): Promise<HeldRole[]> {
  const rows = await db
    .select(HELD_ROLE_COLUMNS)
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(where);
  return (await withPermissions(db, rows)).map((row) => row.held);
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
}

const pairKey = (userId: string, scopeId: string | null) =>
  scopeId === null ? null : `${userId}\u0000${scopeId}`;

async function memberGrants(
  db: AsyncHandle,
  memberships: ReadonlySet<string>,
  userIds: string[],
  vehicleIds: string[]
): Promise<Map<string, ScopeGrants>> {
  const roleRows = await db
    .select({
      ...HELD_ROLE_COLUMNS,
      userId: roleAssignments.userId,
      scopeId: roleAssignments.scopeId,
    })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(
      and(
        inArray(roleAssignments.userId, userIds),
        inArray(roleAssignments.scopeId, vehicleIds),
        eq(roles.scope, 'vehicle')
      )
    )
    .orderBy(roleAssignments.roleId);
  const overrideRows = await db
    .select({
      ...OVERRIDE_COLUMNS,
      userId: permissionOverrides.userId,
      scopeId: permissionOverrides.scopeId,
    })
    .from(permissionOverrides)
    .where(
      and(
        inArray(permissionOverrides.userId, userIds),
        eq(permissionOverrides.scope, 'vehicle'),
        inArray(permissionOverrides.scopeId, vehicleIds)
      )
    );
  const rolesByPair = groupBy(await withPermissions(db, roleRows), (row) =>
    pairKey(row.userId, row.scopeId)
  );
  const overridesByPair = groupBy(overrideRows, (row) => pairKey(row.userId, row.scopeId));
  return new Map(
    [...memberships].map((key) => [
      key,
      {
        roles: (rolesByPair.get(key) ?? []).map((row) => row.held),
        overrides: (overridesByPair.get(key) ?? []).map(({ permission, effect }) => ({
          permission,
          effect,
        })),
      },
    ])
  );
}

async function demoGarageOwners(db: AsyncHandle, ownerIds: string[]): Promise<Set<string>> {
  if (ownerIds.length === 0) return new Set();
  const rows = await db
    .select({ userId: roleAssignments.userId })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(
      and(
        inArray(roleAssignments.userId, ownerIds),
        isNull(roleAssignments.scopeId),
        eq(roles.builtIn, true),
        eq(roles.key, DEMO_ROLE_KEY)
      )
    );
  return new Set(rows.map((row) => row.userId));
}

async function acceptedMemberships(
  db: AsyncHandle,
  userIds: string[],
  vehicleIds: string[]
): Promise<Set<string>> {
  if (userIds.length === 0 || vehicleIds.length === 0) return new Set();
  const rows = await db
    .select({ vehicleId: vehicleShares.vehicleId, userId: vehicleShares.sharedWithId })
    .from(vehicleShares)
    .where(
      and(
        inArray(vehicleShares.vehicleId, vehicleIds),
        inArray(vehicleShares.sharedWithId, userIds),
        eq(vehicleShares.status, 'accepted')
      )
    );
  return new Set(
    rows.flatMap((row) => (row.userId ? [`${row.userId}\u0000${row.vehicleId}`] : []))
  );
}

type FactsByUser = Map<string, Map<string, VehicleFacts | null>>;

async function usersVehiclesFacts(
  db: AsyncHandle,
  userIds: readonly string[],
  vehicleIds: readonly string[]
): Promise<FactsByUser> {
  const facts: FactsByUser = new Map(
    userIds.map((userId) => [userId, new Map(vehicleIds.map((id) => [id, null]))])
  );
  if (userIds.length === 0 || vehicleIds.length === 0) return facts;
  const rows = await db
    .select({ id: vehicles.id, ownerId: vehicles.userId, archivedAt: vehicles.archivedAt })
    .from(vehicles)
    .where(inArray(vehicles.id, [...vehicleIds]));
  const pairs = userIds.flatMap((userId) => rows.map((row) => ({ userId, row })));
  const notOwned = pairs.filter(({ userId, row }) => row.ownerId !== userId);
  const memberships = await acceptedMemberships(
    db,
    [...new Set(notOwned.map((pair) => pair.userId))],
    [...new Set(notOwned.map((pair) => pair.row.id))]
  );
  const keyOf = (userId: string, vehicleId: string) => `${userId}\u0000${vehicleId}`;
  const members = notOwned.filter(({ userId, row }) => memberships.has(keyOf(userId, row.id)));
  const grants = members.length
    ? await memberGrants(
        db,
        memberships,
        [...new Set(members.map((pair) => pair.userId))],
        [...new Set(members.map((pair) => pair.row.id))]
      )
    : new Map<string, ScopeGrants>();
  const strangers = notOwned.filter(({ userId, row }) => !memberships.has(keyOf(userId, row.id)));
  const demoOwners = await demoGarageOwners(db, [
    ...new Set(strangers.map((pair) => pair.row.ownerId)),
  ]);
  for (const { userId, row } of pairs) {
    const owner = row.ownerId === userId;
    const member = memberships.has(keyOf(userId, row.id));
    facts.get(userId)?.set(row.id, {
      ownerId: row.ownerId,
      owner,
      member,
      demoGarage: !owner && !member && demoOwners.has(row.ownerId),
      archived: row.archivedAt != null,
      grants: grants.get(keyOf(userId, row.id)) ?? { roles: [], overrides: [] },
    });
  }
  return facts;
}

export interface SnapshotRow {
  k: string;
  a: string | null;
  b: string | null;
  c: string | null;
  d: string | null;
  e?: unknown;
  [vehicleColumn: `v${number}`]: unknown;
}

const NO_TEXT = sql`cast(null as text)`;
const builtInFlag = sql`case when ${roles.builtIn} then '1' else '0' end`;
const vehicleCells = aliasedColumns(vehicles, 'v');
const noVehicleCells = nullColumns(vehicles);

export interface ExpenseCars {
  expenseId: string;
  plus: readonly string[];
}

export type SnapshotCars = readonly string[] | 'mine' | ExpenseCars;

export function isExpenseCars(cars: SnapshotCars): cars is ExpenseCars {
  return cars !== 'mine' && !Array.isArray(cars);
}

function carsOfExpense(cars: ExpenseCars, column: SQLWrapper): SQL {
  const ofExpense = sql`${column} in (select ${expenses.vehicleId} from ${expenses} where ${eq(expenses.id, cars.expenseId)})`;
  return cars.plus.length
    ? sql`(${ofExpense} or ${inArray(column as never, [...cars.plus])})`
    : ofExpense;
}

function snapshotQuery(userId: string, vehicleIds: readonly string[]): SQL {
  return sql`${snapshotUnion(userId, vehicleIds)} order by 1, 2, 3, 4`;
}

export function carsOfUser(userId: UserRef): SQL {
  return sql`(select ${vehicles.id} from ${vehicles} where ${eq(vehicles.userId, userId)} union select ${vehicleShares.vehicleId} from ${vehicleShares} where ${and(eq(vehicleShares.sharedWithId, userId), eq(vehicleShares.status, 'accepted'))})`;
}

export function snapshotUnion(userId: UserRef, cars: SnapshotCars): SQL {
  const ownerCurrency = sql`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${vehicles.userId})`;
  const ownDriver = sql`(select ${vehicleDrivers.id} from ${vehicleDrivers} where ${and(eq(vehicleDrivers.vehicleId, vehicles.id), eq(vehicleDrivers.userId, userId), isNull(vehicleDrivers.archivedAt))})`;
  const ids = Array.isArray(cars) ? [...cars] : [];
  const anyCars = !Array.isArray(cars) || ids.length > 0;
  const inCars = (column: SQLWrapper): SQL => {
    if (cars === 'mine') return sql`${column} in ${carsOfUser(userId)}`;
    if (isExpenseCars(cars)) return carsOfExpense(cars, column);
    return sql`${column} in (select id from snapshot_cars)`;
  };
  const parts: SQL[] = [
    sql`select 'veh' as k, ${vehicles.id} as a, ${vehicles.userId} as b, ${ownDriver} as c, ${ownerCurrency} as d, ${insertionOrder(vehicles, vehicles.id)} as e, ${vehicleCells} from ${vehicles} where ${anyCars ? inCars(vehicles.id) : sqlFalse()}`,
    sql`select 'srole', ${roles.id}, ${roles.key}, ${builtInFlag}, ${NO_TEXT}, null, ${noVehicleCells} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${serverRolesWhere(userId)}`,
    sql`select 'sover', ${permissionOverrides.permission}, ${permissionOverrides.effect}, ${NO_TEXT}, ${NO_TEXT}, null, ${noVehicleCells} from ${permissionOverrides} where ${overridesWhere(userId, 'server', null)}`,
    sql`select 'perm', ${rolePermissions.roleId}, ${rolePermissions.permission}, ${NO_TEXT}, ${NO_TEXT}, null, ${noVehicleCells} from ${rolePermissions} where ${rolePermissions.roleId} in (select ${roleAssignments.roleId} from ${roleAssignments} where ${eq(roleAssignments.userId, userId)})`,
  ];
  if (anyCars) {
    parts.push(
      sql`select 'share', ${vehicleShares.vehicleId}, ${NO_TEXT}, ${NO_TEXT}, ${NO_TEXT}, ${insertionOrder(vehicleShares, vehicleShares.id)}, ${noVehicleCells} from ${vehicleShares} where ${and(inCars(vehicleShares.vehicleId), eq(vehicleShares.sharedWithId, userId), eq(vehicleShares.status, 'accepted'))}`,
      sql`select 'vrole', ${roleAssignments.scopeId}, ${roles.id}, ${roles.key}, ${builtInFlag}, null, ${noVehicleCells} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(eq(roleAssignments.userId, userId), inCars(roleAssignments.scopeId), eq(roles.scope, 'vehicle'))}`,
      sql`select 'vover', ${permissionOverrides.scopeId}, ${permissionOverrides.permission}, ${permissionOverrides.effect}, ${NO_TEXT}, null, ${noVehicleCells} from ${permissionOverrides} where ${and(eq(permissionOverrides.userId, userId), eq(permissionOverrides.scope, 'vehicle'), inCars(permissionOverrides.scopeId))}`,
      sql`select 'demo', ${roleAssignments.userId}, ${NO_TEXT}, ${NO_TEXT}, ${NO_TEXT}, null, ${noVehicleCells} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(sql`${roleAssignments.userId} in (select ${vehicles.userId} from ${vehicles} where ${inCars(vehicles.id)})`, isNull(roleAssignments.scopeId), eq(roles.builtIn, true), eq(roles.key, DEMO_ROLE_KEY))}`
    );
  }
  const union = sql.join(parts, sql` union all `);
  if (!Array.isArray(cars) || ids.length === 0) return union;
  const rows = sql.join(
    ids.map((id) => sql`(cast(${id} as text))`),
    sql`, `
  );
  return sql`with snapshot_cars(id) as (values ${rows}) ${union}`;
}

const vehicleRowFrom = (row: SnapshotRow): Vehicle =>
  decodeAliased<Vehicle>(vehicles, row as unknown as Record<string, unknown>, 'v');

export interface LoadedCar {
  vehicle: Vehicle;
  ownDriverId: string | null;
  ownerCurrency: string | null;
  insertionOrder: number | string;
}

export const byCreatedThenInserted = (a: LoadedCar, b: LoadedCar): number =>
  (a.vehicle.createdAt?.getTime() ?? 0) - (b.vehicle.createdAt?.getTime() ?? 0) ||
  (a.insertionOrder < b.insertionOrder ? -1 : a.insertionOrder > b.insertionOrder ? 1 : 0);

function loadedCars(rows: readonly SnapshotRow[]): Map<string, LoadedCar> {
  return new Map(
    rows
      .filter((row) => row.k === 'veh')
      .map((row) => [
        String(row.a),
        {
          vehicle: vehicleRowFrom(row),
          ownDriverId: row.c,
          ownerCurrency: row.d,
          insertionOrder: typeof row.e === 'number' ? row.e : String(row.e),
        },
      ])
  );
}

function decodeSnapshot(
  rows: readonly SnapshotRow[],
  userId: string,
  vehicleIds: readonly string[]
): GrantSnapshot {
  const byKind = groupBy(rows, (row) => row.k);
  const kind = (k: string) => byKind.get(k) ?? [];
  const permissions = groupBy(kind('perm'), (row) => row.a);
  const held = (id: string, key: string | null, builtIn: string | null): HeldRole => ({
    id,
    permissions: (permissions.get(id) ?? []).map((row) => String(row.b)),
    builtInDemo: builtIn === '1' && key === DEMO_ROLE_KEY,
  });
  const asOverride = (permission: string | null, effect: string | null): HeldOverride => ({
    permission: String(permission),
    effect: effect as HeldOverride['effect'],
  });
  const server: ScopeGrants = {
    roles: kind('srole').map((row) => held(String(row.a), row.b, row.c)),
    overrides: kind('sover').map((row) => asOverride(row.a, row.b)),
  };
  const owners = new Map(kind('veh').map((row) => [String(row.a), String(row.b)]));
  const archived = new Set(
    kind('veh')
      .filter((row) => vehicleRowFrom(row).archivedAt != null)
      .map((row) => String(row.a))
  );
  const shared = new Set(kind('share').map((row) => row.a));
  const demoOwners = new Set(kind('demo').map((row) => row.a));
  const vehicleRoles = groupBy(kind('vrole'), (row) => row.a);
  const vehicleOverrides = groupBy(kind('vover'), (row) => row.a);
  const grantsOn = (vehicleId: string): ScopeGrants => ({
    roles: (vehicleRoles.get(vehicleId) ?? []).map((row) => held(String(row.b), row.c, row.d)),
    overrides: (vehicleOverrides.get(vehicleId) ?? []).map((row) => asOverride(row.b, row.c)),
  });
  const facts = new Map<string, VehicleFacts | null>();
  for (const vehicleId of vehicleIds) {
    const ownerId = owners.get(vehicleId);
    if (ownerId === undefined) {
      facts.set(vehicleId, null);
      continue;
    }
    const owner = ownerId === userId;
    const member = !owner && shared.has(vehicleId);
    facts.set(vehicleId, {
      ownerId,
      owner,
      member,
      demoGarage: !owner && !member && demoOwners.has(ownerId),
      archived: archived.has(vehicleId),
      grants: member ? grantsOn(vehicleId) : { roles: [], overrides: [] },
    });
  }
  return { server, vehicles: facts };
}

export async function grantSnapshot(
  db: AsyncHandle,
  userId: string,
  vehicleIds: readonly string[],
  cars?: Map<string, LoadedCar>
): Promise<GrantSnapshot> {
  const ids = [...new Set(vehicleIds)];
  const rows = await rawAll<SnapshotRow>(db, snapshotQuery(userId, ids));
  for (const [id, car] of loadedCars(rows)) cars?.set(id, car);
  return decodeSnapshot(rows, userId, ids);
}

function asyncGrantSource(db: AsyncHandle, cars?: Map<string, LoadedCar>): AsyncGrantSource {
  return {
    serverGrants: async (userId) => ({
      roles: await heldRolesAsync(db, serverRolesWhere(userId)),
      overrides: await db
        .select(OVERRIDE_COLUMNS)
        .from(permissionOverrides)
        .where(overridesWhere(userId, 'server', null)),
    }),
    vehiclesFacts: async (userId, vehicleIds) =>
      (await usersVehiclesFacts(db, [userId], vehicleIds)).get(userId) ?? new Map(),
    snapshot: (userId, vehicleIds) => grantSnapshot(db, userId, vehicleIds, cars),
  };
}

function actorFrom(
  userId: string,
  row: { disabledAt: unknown; demoRole: string | null } | undefined
): Actor {
  return { userId, disabled: !row || row.disabledAt !== null, demo: Boolean(row?.demoRole) };
}

async function actorForAsync(db: AsyncHandle, userId: string): Promise<Actor> {
  return actorFrom(userId, await actorQuery(db, userId).then(firstRow));
}

export type MemberRow = {
  k: string;
  a: string | null;
  b: string | null;
  c: string | null;
  d: string | null;
  e: string | null;
};

export function memberAccessQuery(
  members: readonly string[] | SQL,
  vehicleIds: readonly string[] | SQL
): SQL {
  const none = NO_TEXT;
  const flag = (condition: SQL) => sql`case when ${condition} then '1' else '0' end`;
  const inUsers = (column: SQLWrapper): SQL =>
    Array.isArray(members)
      ? inArray(column as never, [...members])
      : sql`${column} in ${members as SQL}`;
  const userIds = { in: inUsers };
  const inCars = (column: SQLWrapper): SQL =>
    Array.isArray(vehicleIds)
      ? inArray(column as never, [...vehicleIds])
      : sql`${column} in ${vehicleIds as SQL}`;
  const parts: SQL[] = [
    sql`select 'actor' as k, ${users.id} as a, ${flag(sql`${users.disabledAt} is not null`)} as b, ${flag(sql`exists (select 1 from ${roleAssignments} where ${demoRoleJoin()})`)} as c, ${none} as d, ${none} as e from ${users} where ${userIds.in(users.id)}`,
    sql`select 'srole', ${roleAssignments.userId}, ${roles.id}, ${roles.key}, ${builtInFlag}, ${none} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(userIds.in(roleAssignments.userId), isNull(roleAssignments.scopeId), eq(roles.scope, 'server'))}`,
    sql`select 'sover', ${permissionOverrides.userId}, ${permissionOverrides.permission}, ${permissionOverrides.effect}, ${none}, ${none} from ${permissionOverrides} where ${and(userIds.in(permissionOverrides.userId), eq(permissionOverrides.scope, 'server'), isNull(permissionOverrides.scopeId))}`,
    sql`select 'perm', ${rolePermissions.roleId}, ${rolePermissions.permission}, ${none}, ${none}, ${none} from ${rolePermissions} where ${rolePermissions.roleId} in (select ${roleAssignments.roleId} from ${roleAssignments} where ${userIds.in(roleAssignments.userId)})`,
  ];
  if (!Array.isArray(vehicleIds) || vehicleIds.length > 0) {
    parts.push(
      sql`select 'veh', ${vehicles.id}, ${vehicles.userId}, ${flag(sql`${vehicles.archivedAt} is not null`)}, ${none}, ${none} from ${vehicles} where ${inCars(vehicles.id)}`,
      sql`select 'share', ${vehicleShares.vehicleId}, ${vehicleShares.sharedWithId}, ${none}, ${none}, ${none} from ${vehicleShares} where ${and(inCars(vehicleShares.vehicleId), userIds.in(vehicleShares.sharedWithId), eq(vehicleShares.status, 'accepted'))}`,
      sql`select 'vrole', ${roleAssignments.userId}, ${roleAssignments.scopeId}, ${roles.id}, ${roles.key}, cast(row_number() over (order by ${roleAssignments.roleId}) as text) from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(userIds.in(roleAssignments.userId), inCars(roleAssignments.scopeId), eq(roles.scope, 'vehicle'))}`,
      sql`select 'rflag', ${roles.id}, ${builtInFlag}, ${none}, ${none}, ${none} from ${roles} where ${roles.id} in (select ${roleAssignments.roleId} from ${roleAssignments} where ${and(userIds.in(roleAssignments.userId), inCars(roleAssignments.scopeId))})`,
      sql`select 'vover', ${permissionOverrides.userId}, ${permissionOverrides.scopeId}, ${permissionOverrides.permission}, ${permissionOverrides.effect}, ${none} from ${permissionOverrides} where ${and(userIds.in(permissionOverrides.userId), eq(permissionOverrides.scope, 'vehicle'), inCars(permissionOverrides.scopeId))}`,
      sql`select 'demo', ${roleAssignments.userId}, ${none}, ${none}, ${none}, ${none} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(sql`${roleAssignments.userId} in (select ${vehicles.userId} from ${vehicles} where ${inCars(vehicles.id)})`, isNull(roleAssignments.scopeId), eq(roles.builtIn, true), eq(roles.key, DEMO_ROLE_KEY))}`
    );
  }
  return sql.join(parts, sql` union all `);
}

interface MembersSnapshot {
  actors: Map<string, Actor>;
  server: Map<string, ScopeGrants>;
  facts: FactsByUser;
}

function decodeMembersSnapshot(
  rows: readonly MemberRow[],
  userIds: string[],
  vehicleIds: string[]
): MembersSnapshot {
  const byKind = groupBy(rows, (row) => row.k);
  const kind = (k: string) => byKind.get(k) ?? [];
  const permissionsOf = groupBy(kind('perm'), (row) => row.a);
  const held = (id: string, key: string | null, builtIn: string | null): HeldRole => ({
    id,
    permissions: (permissionsOf.get(id) ?? []).map((row) => String(row.b)),
    builtInDemo: builtIn === '1' && key === DEMO_ROLE_KEY,
  });
  const actorRows = new Map(kind('actor').map((row) => [String(row.a), row]));
  const actors = new Map(
    userIds.map((userId) => {
      const row = actorRows.get(userId);
      return [userId, { userId, disabled: !row || row.b === '1', demo: row?.c === '1' }];
    })
  );
  const sroles = groupBy(kind('srole'), (row) => row.a);
  const sovers = groupBy(kind('sover'), (row) => row.a);
  const server = new Map(
    userIds.map((userId) => [
      userId,
      {
        roles: (sroles.get(userId) ?? []).map((row) => held(String(row.b), row.c, row.d)),
        overrides: (sovers.get(userId) ?? []).map((row) => ({
          permission: String(row.b),
          effect: row.c as HeldOverride['effect'],
        })),
      },
    ])
  );
  const keyOf = (userId: string, vehicleId: string) => `${userId}\u0000${vehicleId}`;
  const cars = kind('veh').map((row) => ({
    id: String(row.a),
    ownerId: String(row.b),
    archived: row.c === '1',
  }));
  const pairs = userIds.flatMap((userId) => cars.map((row) => ({ userId, row })));
  const notOwned = pairs.filter(({ userId, row }) => row.ownerId !== userId);
  const askedUsers = new Set(notOwned.map((pair) => pair.userId));
  const askedCars = new Set(notOwned.map((pair) => pair.row.id));
  const memberships = new Set(
    kind('share')
      .filter((row) => row.b && askedUsers.has(row.b) && askedCars.has(String(row.a)))
      .map((row) => keyOf(String(row.b), String(row.a)))
  );
  const members = notOwned.filter(({ userId, row }) => memberships.has(keyOf(userId, row.id)));
  const memberUsers = new Set(members.map((pair) => pair.userId));
  const memberCars = new Set(members.map((pair) => pair.row.id));
  const loaded = (row: MemberRow) =>
    memberUsers.has(String(row.a)) && memberCars.has(String(row.b));
  const roleFlags = new Map(kind('rflag').map((row) => [String(row.a), row.b]));
  const vroles = groupBy(
    kind('vrole')
      .filter(loaded)
      .sort((x, y) => Number(x.e) - Number(y.e)),
    (row) => keyOf(String(row.a), String(row.b))
  );
  const vovers = groupBy(kind('vover').filter(loaded), (row) =>
    keyOf(String(row.a), String(row.b))
  );
  const demoOwners = new Set(kind('demo').map((row) => String(row.a)));
  const facts: FactsByUser = new Map(
    userIds.map((userId) => [userId, new Map(vehicleIds.map((id) => [id, null]))])
  );
  for (const { userId, row } of pairs) {
    const key = keyOf(userId, row.id);
    const owner = row.ownerId === userId;
    const member = memberships.has(key);
    facts.get(userId)?.set(row.id, {
      ownerId: row.ownerId,
      owner,
      member,
      demoGarage: !owner && !member && demoOwners.has(row.ownerId),
      archived: row.archived,
      grants: member
        ? {
            roles: (vroles.get(key) ?? []).map((r) =>
              held(String(r.c), r.d, roleFlags.get(String(r.c)) ?? null)
            ),
            overrides: (vovers.get(key) ?? []).map((r) => ({
              permission: String(r.c),
              effect: r.d as HeldOverride['effect'],
            })),
          }
        : { roles: [], overrides: [] },
    });
  }
  return { actors, server, facts };
}

export interface MemberAccess {
  resolvers: Map<string, Resolver>;
  rolesGrant(userId: string, vehicleId: string, permissions: readonly string[]): boolean;
}

export async function memberAccessFor(
  userIds: readonly string[],
  vehicleIds: readonly string[],
  db: AsyncHandle = appContext().asyncDb
): Promise<MemberAccess> {
  const unique = [...new Set(userIds)];
  const cars = [...new Set(vehicleIds)];
  if (unique.length === 0) return { resolvers: new Map(), rolesGrant: () => false };
  const rows = await rawAll<MemberRow>(db, memberAccessQuery(unique, cars));
  return memberAccessFromRows(rows, unique, cars);
}

export async function memberAccessFromRows(
  rows: readonly MemberRow[],
  userIds: readonly string[],
  vehicleIds: readonly string[]
): Promise<MemberAccess> {
  const unique = [...new Set(userIds)];
  const cars = [...new Set(vehicleIds)];
  if (unique.length === 0) return { resolvers: new Map(), rolesGrant: () => false };
  const { actors, server, facts } = decodeMembersSnapshot(rows, unique, cars);
  const resolvers = new Map<string, Resolver>();
  for (const userId of unique) {
    const actor = actors.get(userId) ?? { userId, disabled: true, demo: false };
    const resolver = createLoadingResolver(actor, {
      serverGrants: async () => server.get(userId) ?? { roles: [], overrides: [] },
      vehiclesFacts: async () => facts.get(userId) ?? new Map(),
    });
    await resolver.load(vehicleResources(cars));
    resolvers.set(userId, resolver);
  }
  const rolesGrant = (userId: string, vehicleId: string, permissions: readonly string[]) => {
    const held = facts.get(userId)?.get(vehicleId)?.grants.roles ?? [];
    const granted = new Set(
      held.flatMap((role) => role.permissions.flatMap((p) => [...withImplied(p)]))
    );
    return permissions.every((permission) => granted.has(permission));
  };
  return { resolvers, rolesGrant };
}

export async function loadingResolverFor(
  userId: string,
  db: AsyncHandle = appContext().asyncDb
): Promise<LoadingResolver> {
  return createLoadingResolver(await actorForAsync(db, userId), asyncGrantSource(db));
}

export async function resolverFor(
  userId: string,
  resources: readonly Resource[],
  db: AsyncHandle = appContext().asyncDb
): Promise<Resolver> {
  const resolver = await loadingResolverFor(userId, db);
  await resolver.load(resources);
  return resolver;
}

export function vehicleResources(vehicleIds: Iterable<string>): Resource[] {
  return [...vehicleIds].map((vehicleId) => ({ kind: 'vehicle', vehicleId }));
}

const creating = new WeakMap<Context, Promise<LoadingResolver>>();
const carsAtCheck = new WeakMap<Context, Map<string, LoadedCar>>();

async function resolverForRequest(c: Context): Promise<LoadingResolver> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  if (actor?.userId !== userId) return loadingResolverFor(userId);
  const cars = new Map<string, LoadedCar>();
  carsAtCheck.set(c, cars);
  return createLoadingResolver(actor, asyncGrantSource(appContext().asyncDb, cars));
}

export function primeRequestResolver(
  c: Context,
  actor: Actor,
  rows: readonly SnapshotRow[],
  requested: SnapshotCars
): void {
  const cars = loadedCars(rows);
  const vehicleIds =
    requested === 'mine'
      ? [...cars.keys()]
      : isExpenseCars(requested)
        ? [...new Set([...cars.keys(), ...requested.plus])]
        : [...new Set(requested)];
  let primed: GrantSnapshot | null = decodeSnapshot(rows, actor.userId, vehicleIds);
  const source = asyncGrantSource(appContext().asyncDb, cars);
  const fetchSnapshot = source.snapshot as NonNullable<AsyncGrantSource['snapshot']>;
  source.snapshot = async (userId, ids) => {
    const ready = primed;
    primed = null;
    if (ready && userId === actor.userId && ids.every((id) => ready.vehicles.has(id))) return ready;
    return fetchSnapshot(userId, ids);
  };
  carsAtCheck.set(c, cars);
  if (requested === 'mine') memberCarsLoaded.set(c, memberListOrder(rows, cars, actor.userId));
  c.set('resolver', createLoadingResolver(actor, source));
}

function byOrder(a: number | string, b: number | string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function memberListOrder(
  rows: readonly SnapshotRow[],
  cars: ReadonlyMap<string, LoadedCar>,
  userId: string
): string[] {
  const owned = [...cars.values()]
    .filter((car) => car.vehicle.userId === userId)
    .sort((a, b) => byOrder(a.insertionOrder, b.insertionOrder))
    .map((car) => car.vehicle.id);
  const shared = rows
    .filter(
      (row) => row.k === 'share' && row.a !== null && cars.has(row.a) && !owned.includes(row.a)
    )
    .map((row) => ({ id: String(row.a), order: typeof row.e === 'number' ? row.e : String(row.e) }))
    .sort((a, b) => byOrder(a.order, b.order))
    .map((share) => share.id);
  return [...new Set([...owned, ...shared])];
}

const memberCarsLoaded = new WeakMap<Context, string[]>();

export function memberCarsAtCheck(c: Context): string[] | undefined {
  return memberCarsLoaded.get(c);
}

export function readableCarsAtCheck(c: Context): LoadedCar[] | undefined {
  const cars = carsAtCheck.get(c);
  if (!cars || !memberCarsLoaded.has(c)) return undefined;
  return [...cars.keys()].flatMap((id) => {
    const car = carAtCheck(c, id);
    return car ? [car] : [];
  });
}

export function carAtCheck(c: Context, vehicleId: string): LoadedCar | undefined {
  const car = carsAtCheck.get(c)?.get(vehicleId);
  const resolver = c.get('resolver');
  if (!car || !resolver) return undefined;
  return resolver.can('vehicle.read', { kind: 'vehicle', vehicleId }).allow ? car : undefined;
}

export async function loadResolver(
  c: Context,
  resources: readonly Resource[]
): Promise<LoadingResolver> {
  let resolver = c.get('resolver');
  if (!resolver) {
    let pending = creating.get(c);
    if (!pending) {
      pending = resolverForRequest(c);
      creating.set(c, pending);
    }
    resolver = await pending;
    c.set('resolver', resolver);
  }
  await resolver.load(resources);
  return resolver;
}

export function requestResolver(c: Context): Resolver {
  const resolver = c.get('resolver');
  if (!resolver) throw new ScopeNotLoadedError('request');
  return resolver;
}

async function roleManagerCount(tx: AsyncHandle): Promise<number> {
  const viaRoles = await tx
    .selectDistinct({ userId: roleAssignments.userId })
    .from(roleAssignments)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roleAssignments.roleId))
    .where(
      and(isNull(roleAssignments.scopeId), eq(rolePermissions.permission, ROLE_MANAGE_PERMISSION))
    );
  const viaOverrides = await tx
    .selectDistinct({ userId: permissionOverrides.userId })
    .from(permissionOverrides)
    .where(
      and(
        eq(permissionOverrides.scope, 'server'),
        eq(permissionOverrides.permission, ROLE_MANAGE_PERMISSION),
        eq(permissionOverrides.effect, 'allow')
      )
    );
  const candidates = [...new Set([...viaRoles, ...viaOverrides].map((row) => row.userId))].filter(
    (userId) => !isDemoActor({ userId, disabled: false })
  );
  if (candidates.length === 0) return 0;
  const waiting = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, candidates), isNotNull(users.pendingApprovalAt)));
  const waitingIds = new Set(waiting.map((row) => row.id));
  const server: Resource = { kind: 'server' };
  let count = 0;
  for (const userId of candidates) {
    if (waitingIds.has(userId)) continue;
    const resolver = await resolverFor(userId, [server], tx);
    if (resolver.can(ROLE_MANAGE_PERMISSION, server).allow) count++;
  }
  return count;
}

export async function keepingARoleManager<T>(
  asyncDb: AsyncAppDatabase,
  change: (tx: AsyncTransaction) => Promise<T>,
  refusal = 'At least one person must keep the permission to manage roles'
): Promise<T> {
  return asyncDb.transaction(async (tx) => {
    const before = await roleManagerCount(tx);
    const result = await change(tx);
    if (before > 0 && (await roleManagerCount(tx)) === 0) {
      throw new ConflictError(refusal);
    }
    return result;
  });
}

export async function perPersonVehicleGrants(db: AsyncHandle, ownerId: string) {
  const owned = db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, ownerId));
  const overrides = await db
    .select()
    .from(permissionOverrides)
    .where(inArray(permissionOverrides.scopeId, owned));
  const rows = await db
    .select()
    .from(roleAssignments)
    .where(
      and(
        inArray(roleAssignments.scopeId, owned),
        notInArray(roleAssignments.roleId, [shareRoleId('editor'), shareRoleId('viewer')])
      )
    );
  const coOwnerShares = await db
    .select({ vehicleId: vehicleShares.vehicleId, userId: vehicleShares.sharedWithId })
    .from(vehicleShares)
    .where(
      and(
        inArray(vehicleShares.vehicleId, owned),
        eq(vehicleShares.status, 'accepted'),
        eq(vehicleShares.level, 'co_owner')
      )
    );
  const fromShareLevel = new Set(coOwnerShares.map((s) => `${s.vehicleId} ${s.userId}`));
  const assignments = rows.filter(
    (row) =>
      row.roleId !== shareRoleId('co_owner') || !fromShareLevel.has(`${row.scopeId} ${row.userId}`)
  );
  return { overrides, assignments };
}
