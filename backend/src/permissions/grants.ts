import { and, eq, inArray, isNotNull, isNull, notInArray, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../app-context';
import type { AsyncAppDatabase, AsyncHandle, AsyncTransaction } from '../db/async-sqlite';
import { firstRow } from '../db/first-row';
import {
  permissionOverrides,
  roleAssignments,
  rolePermissions,
  roles,
  users,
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
  type HeldRole,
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

function serverRolesWhere(userId: string): SQL | undefined {
  return and(
    eq(roleAssignments.userId, userId),
    isNull(roleAssignments.scopeId),
    eq(roles.scope, 'server')
  );
}

function vehicleRolesWhere(userId: string, vehicleId: string): SQL | undefined {
  return and(
    eq(roleAssignments.userId, userId),
    eq(roleAssignments.scopeId, vehicleId),
    eq(roles.scope, 'vehicle')
  );
}

function overridesWhere(
  userId: string,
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

export async function vehicleRolesGrant(
  db: AsyncHandle,
  member: { userId: string; vehicleId: string },
  permissions: readonly string[]
): Promise<boolean> {
  const held = await heldRolesAsync(db, vehicleRolesWhere(member.userId, member.vehicleId));
  const granted = new Set(
    held.flatMap((role) => role.permissions.flatMap((p) => [...withImplied(p)]))
  );
  return permissions.every((permission) => granted.has(permission));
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

async function memberGrants(
  db: AsyncHandle,
  userId: string,
  vehicleIds: string[]
): Promise<Map<string, ScopeGrants>> {
  const roleRows = await db
    .select({ ...HELD_ROLE_COLUMNS, scopeId: roleAssignments.scopeId })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(
      and(
        eq(roleAssignments.userId, userId),
        inArray(roleAssignments.scopeId, vehicleIds),
        eq(roles.scope, 'vehicle')
      )
    );
  const overrideRows = await db
    .select({ ...OVERRIDE_COLUMNS, scopeId: permissionOverrides.scopeId })
    .from(permissionOverrides)
    .where(
      and(
        eq(permissionOverrides.userId, userId),
        eq(permissionOverrides.scope, 'vehicle'),
        inArray(permissionOverrides.scopeId, vehicleIds)
      )
    );
  const rolesByCar = groupBy(await withPermissions(db, roleRows), (row) => row.scopeId);
  const overridesByCar = groupBy(overrideRows, (row) => row.scopeId);
  return new Map(
    vehicleIds.map((vehicleId) => [
      vehicleId,
      {
        roles: (rolesByCar.get(vehicleId) ?? []).map((row) => row.held),
        overrides: (overridesByCar.get(vehicleId) ?? []).map(({ permission, effect }) => ({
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

async function acceptedShareVehicleIds(
  db: AsyncHandle,
  userId: string,
  vehicleIds: string[]
): Promise<Set<string>> {
  if (vehicleIds.length === 0) return new Set();
  const rows = await db
    .select({ vehicleId: vehicleShares.vehicleId })
    .from(vehicleShares)
    .where(
      and(
        inArray(vehicleShares.vehicleId, vehicleIds),
        eq(vehicleShares.sharedWithId, userId),
        eq(vehicleShares.status, 'accepted')
      )
    );
  return new Set(rows.map((row) => row.vehicleId));
}

async function vehiclesFacts(
  db: AsyncHandle,
  userId: string,
  vehicleIds: readonly string[]
): Promise<Map<string, VehicleFacts | null>> {
  const facts = new Map<string, VehicleFacts | null>(vehicleIds.map((id) => [id, null]));
  if (vehicleIds.length === 0) return facts;
  const rows = await db
    .select({ id: vehicles.id, ownerId: vehicles.userId })
    .from(vehicles)
    .where(inArray(vehicles.id, [...vehicleIds]));
  const notOwned = rows.filter((row) => row.ownerId !== userId);
  const memberIds = await acceptedShareVehicleIds(
    db,
    userId,
    notOwned.map((row) => row.id)
  );
  const grants = memberIds.size
    ? await memberGrants(db, userId, [...memberIds])
    : new Map<string, ScopeGrants>();
  const strangers = notOwned.filter((row) => !memberIds.has(row.id));
  const demoOwners = await demoGarageOwners(db, [...new Set(strangers.map((row) => row.ownerId))]);
  for (const row of rows) {
    const owner = row.ownerId === userId;
    const member = memberIds.has(row.id);
    facts.set(row.id, {
      ownerId: row.ownerId,
      owner,
      member,
      demoGarage: !owner && !member && demoOwners.has(row.ownerId),
      grants: grants.get(row.id) ?? { roles: [], overrides: [] },
    });
  }
  return facts;
}

function asyncGrantSource(db: AsyncHandle): AsyncGrantSource {
  return {
    serverGrants: async (userId) => ({
      roles: await heldRolesAsync(db, serverRolesWhere(userId)),
      overrides: await db
        .select(OVERRIDE_COLUMNS)
        .from(permissionOverrides)
        .where(overridesWhere(userId, 'server', null)),
    }),
    vehiclesFacts: (userId, vehicleIds) => vehiclesFacts(db, userId, vehicleIds),
  };
}

async function actorForAsync(db: AsyncHandle, userId: string): Promise<Actor> {
  const row = await actorQuery(db, userId).then(firstRow);
  return { userId, disabled: !row || row.disabledAt !== null, demo: Boolean(row?.demoRole) };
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

async function resolverForRequest(c: Context): Promise<LoadingResolver> {
  const userId = c.get('user').id;
  const actor = c.get('actor');
  if (actor?.userId !== userId) return loadingResolverFor(userId);
  const db = appContext().asyncDb;
  return createLoadingResolver(actor, asyncGrantSource(db));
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
  const candidates = [...new Set([...viaRoles, ...viaOverrides].map((row) => row.userId))];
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
