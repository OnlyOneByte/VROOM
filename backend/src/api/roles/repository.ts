import {
  and,
  countDistinct,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { leftJoinJsonArrayElements, rawAll, typedParam } from '../../db/dialect';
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

type NewRole = typeof roles.$inferInsert;
type NewAssignment = typeof roleAssignments.$inferInsert;
type NewOverride = typeof permissionOverrides.$inferInsert;

export async function permissionsOf(db: AppHandle, roleId: string): Promise<string[]> {
  const rows = await db
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.permission);
}

function oneParamIdList(ids: string[]): SQL {
  const listed = leftJoinJsonArrayElements(typedParam(JSON.stringify(ids), 'text'), 'listed');
  return sql`(SELECT ${listed.element} FROM (SELECT 1 AS one) AS anchor ${listed.join})`;
}

export async function permissionsOfRoles(
  db: AppHandle,
  roleIds: string[]
): Promise<Map<string, string[]>> {
  const byRole = new Map(roleIds.map((id) => [id, [] as string[]]));
  if (roleIds.length === 0) return byRole;
  const rows = await db
    .select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, oneParamIdList(roleIds)))
    .orderBy(rolePermissions.roleId, rolePermissions.permission);
  for (const row of rows) byRole.get(row.roleId)?.push(row.permission);
  return byRole;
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

export function listRoles(db: AppHandle, where: SQL | undefined): Promise<Role[]> {
  return db.select().from(roles).where(where).orderBy(roles.createdAt);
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
  return Boolean(user);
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
  return Boolean(taken);
}

export async function insertRole(
  db: AppHandle,
  values: NewRole,
  permissions: string[]
): Promise<Role> {
  const [created] = await db.insert(roles).values(values).returning();
  if (!created) throw new Error('Role insert returned no row');
  if (permissions.length > 0) {
    await db
      .insert(rolePermissions)
      .values(permissions.map((permission) => ({ roleId: created.id, permission })));
  }
  return created;
}

export async function updateRole(
  db: AppHandle,
  id: string,
  patch: Partial<Pick<NewRole, 'name' | 'color'>>
): Promise<Role | undefined> {
  const [updated] = await db
    .update(roles)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(roles.id, id))
    .returning();
  return updated;
}

export async function deleteRole(db: AppHandle, id: string): Promise<void> {
  await db.delete(roles).where(eq(roles.id, id));
}

export async function replacePermissions(
  db: AppHandle,
  roleId: string,
  permissions: string[]
): Promise<void> {
  await db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
  if (permissions.length > 0) {
    await db
      .insert(rolePermissions)
      .values(permissions.map((permission) => ({ roleId, permission })));
  }
}

export type AssignmentKey = { userId: string; roleId: string; scopeId: string | null };

function assignmentWhere(key: AssignmentKey) {
  return and(
    eq(roleAssignments.userId, key.userId),
    eq(roleAssignments.roleId, key.roleId),
    key.scopeId ? eq(roleAssignments.scopeId, key.scopeId) : isNull(roleAssignments.scopeId)
  );
}

export async function insertAssignment(db: AppHandle, values: NewAssignment) {
  const [row] = await db.insert(roleAssignments).values(values).returning();
  return row;
}

export function findAssignment(db: AppHandle, key: AssignmentKey) {
  return db.select().from(roleAssignments).where(assignmentWhere(key)).then(firstRow);
}

export async function deleteAssignment(db: AppHandle, key: AssignmentKey): Promise<void> {
  await db.delete(roleAssignments).where(assignmentWhere(key));
}

export async function vehiclePermissionsHeld(
  db: AppHandle,
  userId: string,
  vehicleId: string
): Promise<string[]> {
  const rows = await db
    .select({ permission: rolePermissions.permission })
    .from(roleAssignments)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roleAssignments.roleId))
    .where(and(eq(roleAssignments.userId, userId), eq(roleAssignments.scopeId, vehicleId)));
  return rows.map((row) => row.permission);
}

export async function hasVehicleRolesGrantedBy(
  db: AppHandle,
  member: { userId: string; vehicleId: string },
  grantedBy: string,
  exceptRoleIds: string[]
): Promise<boolean> {
  const row = await db
    .select({ id: roleAssignments.id })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.userId, member.userId),
        eq(roleAssignments.scopeId, member.vehicleId),
        eq(roleAssignments.grantedBy, grantedBy),
        notInArray(roleAssignments.roleId, exceptRoleIds)
      )
    )
    .then(firstRow);
  return Boolean(row);
}

export type OverrideTarget = { scope: RoleScope; userId: string; scopeId: string | null };
export type OverrideKey = OverrideTarget & { permission: string };

function overrideWhere(target: OverrideTarget) {
  return and(
    eq(permissionOverrides.userId, target.userId),
    eq(permissionOverrides.scope, target.scope),
    target.scopeId
      ? eq(permissionOverrides.scopeId, target.scopeId)
      : isNull(permissionOverrides.scopeId)
  );
}

function overrideKeyWhere(key: OverrideKey) {
  return and(overrideWhere(key), eq(permissionOverrides.permission, key.permission));
}

function vehicleOverridesWhere(member: { userId: string; vehicleId: string }) {
  return and(
    eq(permissionOverrides.userId, member.userId),
    eq(permissionOverrides.scope, 'vehicle'),
    eq(permissionOverrides.scopeId, member.vehicleId)
  );
}

export function findOverrides(db: AppHandle, target: OverrideTarget) {
  return db.select().from(permissionOverrides).where(overrideWhere(target));
}

export function findOverride(db: AppHandle, key: OverrideKey) {
  return db.select().from(permissionOverrides).where(overrideKeyWhere(key)).then(firstRow);
}

export async function replaceOverride(
  db: AppHandle,
  key: OverrideKey,
  setting: Pick<NewOverride, 'effect' | 'setBy'>
) {
  await db.delete(permissionOverrides).where(overrideKeyWhere(key));
  const [inserted] = await db
    .insert(permissionOverrides)
    .values({ ...key, ...setting })
    .returning();
  return inserted;
}

export async function deleteOverride(db: AppHandle, key: OverrideKey): Promise<void> {
  await db.delete(permissionOverrides).where(overrideKeyWhere(key));
}

export function vehicleOverridesOf(db: AppHandle, member: { userId: string; vehicleId: string }) {
  return db
    .select({ permission: permissionOverrides.permission, setBy: permissionOverrides.setBy })
    .from(permissionOverrides)
    .where(vehicleOverridesWhere(member));
}

export async function hasVehicleOverridesSetBy(
  db: AppHandle,
  member: { userId: string; vehicleId: string },
  setBy: string,
  permissions: readonly string[]
): Promise<boolean> {
  const row = await db
    .select({ id: permissionOverrides.id })
    .from(permissionOverrides)
    .where(
      and(
        vehicleOverridesWhere(member),
        inArray(permissionOverrides.permission, [...permissions]),
        eq(permissionOverrides.setBy, setBy)
      )
    )
    .then(firstRow);
  return Boolean(row);
}

export type PeopleRow = {
  k: string;
  a: string | null;
  b: string | null;
  c: string | null;
  d: string | null;
  e: string | null;
};

export function peopleRowsOn(
  db: AppHandle,
  vehicleId: string,
  withAccess: boolean
): Promise<PeopleRow[]> {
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
  return rawAll<PeopleRow>(db, sql.join(parts, sql` union all `));
}
