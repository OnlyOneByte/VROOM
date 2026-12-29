import { and, eq, inArray, isNotNull, isNull, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { rawAll, writerLock } from '../db/dialect';
import type { AppDb, AppHandle, AppTx } from '../db/handle';
import { type LockTarget, lockKey } from '../db/row-locks';
import { permissionOverrides, roleAssignments, rolePermissions, users } from '../db/schema';
import { ConflictError, ForbiddenError } from '../errors';
import {
  type MemberRow,
  memberAccessFromRows,
  memberAccessQuery,
  ROLE_MANAGE_PERMISSION,
  resolverFor,
} from './grants';
import { isDemoActor, type Resolver, type Resource } from './resolve';
import { FULL_ADMIN_PERMISSIONS } from './server-admins';

const ROLE_MANAGERS_LOCK = 'role-managers';
const MANAGE: readonly string[] = [ROLE_MANAGE_PERMISSION];
const SERVER: Resource = { kind: 'server' };

export async function holdRoleManagers(tx: AppHandle): Promise<void> {
  await lockKey(tx, ROLE_MANAGERS_LOCK);
}

export function roleManagersLock(): LockTarget[] {
  const key = writerLock(ROLE_MANAGERS_LOCK);
  return key ? [{ strength: 'no key update', rows: sql`select 1 from (${key}) as held` }] : [];
}

export function roleManageGrantOf(user: SQLWrapper | string): SQL {
  const viaRole = sql`select 1 from ${roleAssignments} inner join ${rolePermissions} on ${eq(rolePermissions.roleId, roleAssignments.roleId)} where ${and(eq(roleAssignments.userId, user), isNull(roleAssignments.scopeId), eq(rolePermissions.permission, ROLE_MANAGE_PERMISSION))}`;
  const viaOverride = sql`select 1 from ${permissionOverrides} where ${and(eq(permissionOverrides.userId, user), eq(permissionOverrides.scope, 'server'), eq(permissionOverrides.permission, ROLE_MANAGE_PERMISSION), eq(permissionOverrides.effect, 'allow'))}`;
  return sql`(exists (${viaRole}) or exists (${viaOverride}))`;
}

function leaverAndRemainingManagers(leaving: string): SQL {
  const remaining = and(
    isNull(users.pendingApprovalAt),
    isNull(users.disabledAt),
    isNull(users.deletionDueAt),
    roleManageGrantOf(users.id)
  );
  return sql`(select ${users.id} from ${users} where ${eq(users.id, leaving)} or (${remaining}))`;
}

function signInIgnored(rows: readonly MemberRow[], userId: string): MemberRow[] {
  return rows.map((row) =>
    row.k === 'actor' && String(row.a) === userId ? { ...row, b: '0' } : row
  );
}

async function grantsIgnoringSignIn(tx: AppHandle, userId: string): Promise<Resolver | undefined> {
  const rows = signInIgnored(await rawAll<MemberRow>(tx, memberAccessQuery([userId], [])), userId);
  const { resolvers } = await memberAccessFromRows(rows, [userId], []);
  return resolvers.get(userId);
}

export async function leavesAnAdmin(tx: AppHandle, leaving: string): Promise<boolean> {
  const rows = signInIgnored(
    await rawAll<MemberRow>(tx, memberAccessQuery(leaverAndRemainingManagers(leaving), [])),
    leaving
  );
  const userIds = [...new Set(rows.filter((row) => row.k === 'actor').map((row) => String(row.a)))];
  const { resolvers } = await memberAccessFromRows(rows, userIds, []);
  const holds = (userId: string, permissions: readonly string[]) =>
    permissions.every((permission) => resolvers.get(userId)?.can(permission, SERVER).allow);
  if (!holds(leaving, MANAGE)) return true;
  const needs = holds(leaving, FULL_ADMIN_PERMISSIONS) ? FULL_ADMIN_PERMISSIONS : MANAGE;
  return userIds.some(
    (userId) =>
      userId !== leaving && !isDemoActor({ userId, disabled: false }) && holds(userId, needs)
  );
}

async function roleManagerCount(tx: AppHandle): Promise<number> {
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
  let count = 0;
  for (const userId of candidates) {
    if (waitingIds.has(userId)) continue;
    const resolver = await resolverFor(userId, [SERVER], tx);
    if (resolver.can(ROLE_MANAGE_PERMISSION, SERVER).allow) count++;
  }
  return count;
}

export async function keepingARoleManager<T>(
  asyncDb: AppDb,
  change: (tx: AppTx) => Promise<T>,
  refusal = 'At least one person must keep the permission to manage roles'
): Promise<T> {
  return asyncDb.transaction(async (tx) => {
    await holdRoleManagers(tx);
    const before = await roleManagerCount(tx);
    const result = await change(tx);
    if (before > 0 && (await roleManagerCount(tx)) === 0) {
      throw new ConflictError(refusal);
    }
    return result;
  });
}

export async function refuseOutranking(
  tx: AppHandle,
  actor: Resolver,
  targetId: string,
  refusal: string
): Promise<void> {
  if (actor.can(ROLE_MANAGE_PERMISSION, SERVER).allow) return;
  const target = await grantsIgnoringSignIn(tx, targetId);
  if (target?.can(ROLE_MANAGE_PERMISSION, SERVER).allow) throw new ForbiddenError(refusal);
}
