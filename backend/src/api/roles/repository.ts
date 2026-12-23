import { and, countDistinct, eq, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
import {
  permissionOverrides,
  type Role,
  roleAssignments,
  rolePermissions,
  roles,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { memberAccessQuery } from '../../permissions/grants';
import type { RoleScope } from '../../permissions/roles';

type PermissionOverride = typeof permissionOverrides.$inferSelect;
type RoleAssignment = typeof roleAssignments.$inferSelect;

export type VisibleRoles = { scope: 'server' } | { scope: 'vehicle'; ownerUserId: string };

export interface AssignmentKey {
  userId: string;
  roleId: string;
  scopeId: string | null;
}

export interface OverrideTarget {
  userId: string;
  scope: RoleScope;
  scopeId: string | null;
}

export interface OverrideKey extends OverrideTarget {
  permission: string;
}

export async function permissionsOf(db: AppHandle, roleId: string): Promise<string[]> {
  const rows = await db
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.permission);
}

export function listRoles(db: AppHandle, visible: VisibleRoles): Promise<Role[]> {
  const where =
    visible.scope === 'server'
      ? eq(roles.scope, 'server')
      : and(
          eq(roles.scope, 'vehicle'),
          or(eq(roles.builtIn, true), eq(roles.ownerUserId, visible.ownerUserId))
        );
  return db.select().from(roles).where(where).orderBy(roles.createdAt);
}

export async function holdersOf(
  db: AppHandle,
  scope: RoleScope,
  userId: string
): Promise<Map<string, number>> {
  const ownCars = db.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId));
  const rows = await db
    .select({ roleId: roleAssignments.roleId, holders: countDistinct(roleAssignments.userId) })
    .from(roleAssignments)
    .where(
      scope === 'server'
        ? isNull(roleAssignments.scopeId)
        : inArray(roleAssignments.scopeId, ownCars)
    )
    .groupBy(roleAssignments.roleId);
  return new Map(rows.map((row) => [row.roleId, Number(row.holders)]));
}

export function findRole(db: AppHandle, id: string): Promise<Role | undefined> {
  return db.select().from(roles).where(eq(roles.id, id)).then(firstRow);
}

export async function vehicleOwnerId(db: AppHandle, vehicleId: string): Promise<string | null> {
  const owner = await db
    .select({ id: vehicles.userId })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  return owner?.id ?? null;
}

export async function userExists(db: AppHandle, userId: string): Promise<boolean> {
  const user = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return user !== undefined;
}

export async function roleNameTaken(
  db: AppHandle,
  scope: RoleScope,
  ownerUserId: string | null,
  name: string,
  exceptId?: string
): Promise<boolean> {
  const library =
    scope === 'vehicle' && ownerUserId
      ? or(eq(roles.builtIn, true), eq(roles.ownerUserId, ownerUserId))
      : undefined;
  const taken = await db
    .select({ id: roles.id })
    .from(roles)
    .where(
      and(
        eq(roles.scope, scope),
        library,
        sql`lower(${roles.name}) = lower(${name})`,
        exceptId ? ne(roles.id, exceptId) : undefined
      )
    )
    .then(firstRow);
  return taken !== undefined;
}

export async function insertRole(
  db: AppHandle,
  values: { scope: RoleScope; name: string; color: string | null; ownerUserId: string | null }
): Promise<Role | undefined> {
  const [created] = await db.insert(roles).values(values).returning();
  return created;
}

export async function insertRolePermissions(
  db: AppHandle,
  roleId: string,
  permissions: string[]
): Promise<void> {
  if (permissions.length === 0) return;
  await db
    .insert(rolePermissions)
    .values(permissions.map((permission) => ({ roleId, permission })));
}

export async function updateRole(
  db: AppHandle,
  id: string,
  changes: { name?: string; color?: string | null }
): Promise<Role | undefined> {
  const [updated] = await db
    .update(roles)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(roles.id, id))
    .returning();
  return updated;
}

export async function deleteRole(db: AppHandle, id: string): Promise<void> {
  await db.delete(roles).where(eq(roles.id, id));
}

export async function replaceRolePermissions(
  db: AppHandle,
  roleId: string,
  permissions: string[]
): Promise<void> {
  await db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
  await insertRolePermissions(db, roleId, permissions);
}

export async function insertAssignment(
  db: AppHandle,
  values: AssignmentKey & { grantedBy: string }
): Promise<RoleAssignment | undefined> {
  const [row] = await db.insert(roleAssignments).values(values).returning();
  return row;
}

function assignmentWhere({ userId, roleId, scopeId }: AssignmentKey) {
  return and(
    eq(roleAssignments.userId, userId),
    eq(roleAssignments.roleId, roleId),
    scopeId ? eq(roleAssignments.scopeId, scopeId) : isNull(roleAssignments.scopeId)
  );
}

export function findAssignment(
  db: AppHandle,
  key: AssignmentKey
): Promise<RoleAssignment | undefined> {
  return db.select().from(roleAssignments).where(assignmentWhere(key)).then(firstRow);
}

export async function deleteAssignment(db: AppHandle, key: AssignmentKey): Promise<void> {
  await db.delete(roleAssignments).where(assignmentWhere(key));
}

function overrideWhere({ scope, userId, scopeId }: OverrideTarget) {
  return and(
    eq(permissionOverrides.userId, userId),
    eq(permissionOverrides.scope, scope),
    scopeId ? eq(permissionOverrides.scopeId, scopeId) : isNull(permissionOverrides.scopeId)
  );
}

function overrideKeyWhere(key: OverrideKey) {
  return and(overrideWhere(key), eq(permissionOverrides.permission, key.permission));
}

export function listOverrides(
  db: AppHandle,
  target: OverrideTarget
): Promise<PermissionOverride[]> {
  return db.select().from(permissionOverrides).where(overrideWhere(target));
}

export function findOverride(
  db: AppHandle,
  key: OverrideKey
): Promise<PermissionOverride | undefined> {
  return db.select().from(permissionOverrides).where(overrideKeyWhere(key)).then(firstRow);
}

export async function deleteOverride(db: AppHandle, key: OverrideKey): Promise<void> {
  await db.delete(permissionOverrides).where(overrideKeyWhere(key));
}

export async function replaceOverride(
  db: AppHandle,
  values: OverrideKey & { effect: 'allow' | 'deny'; setBy: string }
): Promise<PermissionOverride | undefined> {
  await deleteOverride(db, values);
  const [inserted] = await db.insert(permissionOverrides).values(values).returning();
  return inserted;
}

type PeopleRow = {
  k: string;
  a: string | null;
  b: string | null;
  c: string | null;
  d: string | null;
  e: string | null;
};

export async function peopleRows(db: AppHandle, vehicleId: string, withAccess: boolean) {
  const none = sql`cast(null as text)`;
  const asText = (value: SQL) => sql`cast(${value} as text)`;
  const people = sql`(select ${vehicles.userId} from ${vehicles} where ${eq(vehicles.id, vehicleId)} union select ${vehicleShares.sharedWithId} from ${vehicleShares} where ${and(eq(vehicleShares.vehicleId, vehicleId), eq(vehicleShares.status, 'accepted'))})`;
  const parts = [
    sql`select 'owner' as k, ${users.id} as a, ${users.displayName} as b, ${none} as c, ${none} as d, ${none} as e from ${vehicles} inner join ${users} on ${eq(users.id, vehicles.userId)} where ${eq(vehicles.id, vehicleId)}`,
    sql`select 'member', ${users.id}, ${users.displayName}, ${asText(sql`row_number() over (order by ${vehicleShares.createdAt}, ${vehicleShares.id})`)}, ${none}, ${none} from ${vehicleShares} inner join ${users} on ${eq(users.id, vehicleShares.sharedWithId)} where ${and(eq(vehicleShares.vehicleId, vehicleId), eq(vehicleShares.status, 'accepted'))}`,
    sql`select 'owner_id', ${vehicles.userId}, ${none}, ${none}, ${none}, ${none} from ${vehicles} where ${eq(vehicles.id, vehicleId)}`,
    sql`select 'role', ${roleAssignments.userId}, ${roles.id}, ${roles.key}, ${roles.name}, ${asText(sql`row_number() over (order by ${roles.name}, ${roles.id})`)} from ${roleAssignments} inner join ${roles} on ${eq(roles.id, roleAssignments.roleId)} where ${and(sql`${roleAssignments.userId} in ${people}`, eq(roleAssignments.scopeId, vehicleId))}`,
    sql`select 'built_in', ${roles.id}, ${sql`case when ${roles.builtIn} then '1' else '0' end`}, ${none}, ${none}, ${none} from ${roles} where ${roles.id} in (select ${roleAssignments.roleId} from ${roleAssignments} where ${and(sql`${roleAssignments.userId} in ${people}`, eq(roleAssignments.scopeId, vehicleId))})`,
    sql`select 'override', ${permissionOverrides.userId}, ${permissionOverrides.permission}, ${permissionOverrides.effect}, ${asText(sql`row_number() over (order by ${permissionOverrides.permission}, ${permissionOverrides.effect})`)}, ${none} from ${permissionOverrides} where ${and(sql`${permissionOverrides.userId} in ${people}`, eq(permissionOverrides.scope, 'vehicle'), eq(permissionOverrides.scopeId, vehicleId))}`,
  ];
  if (withAccess) parts.push(memberAccessQuery(people, [vehicleId]));
  const rows = await rawAll<PeopleRow>(db, sql.join(parts, sql` union all `));
  const of = (k: string) => rows.filter((row) => row.k === k);
  const rank = (value: string | null) => Number(value);
  const ownerId = of('owner_id')[0]?.a ?? null;
  const ordered = [...of('owner'), ...of('member').sort((x, y) => rank(x.c) - rank(y.c))];
  const seen = new Set<string>();
  const persons = ordered.flatMap((row) => {
    const id = String(row.a);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, displayName: row.b }];
  });
  const builtIn = new Map(of('built_in').map((row) => [String(row.a), row.b === '1']));
  const roleRows = of('role')
    .sort((x, y) => rank(x.e) - rank(y.e))
    .map((row) => ({
      userId: String(row.a),
      id: String(row.b),
      key: row.c,
      name: String(row.d),
      builtIn: builtIn.get(String(row.b)) ?? false,
    }));
  const overrideRows = of('override')
    .sort((x, y) => rank(x.d) - rank(y.d))
    .map((row) => ({
      userId: String(row.a),
      permission: String(row.b),
      effect: row.c as 'allow' | 'deny',
    }));
  return { ownerId, persons, roleRows, overrideRows, rows };
}
