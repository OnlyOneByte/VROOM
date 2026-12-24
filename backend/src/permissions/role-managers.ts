import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { AppDb, AppHandle, AppTx } from '../db/handle';
import { lockKey } from '../db/row-locks';
import { permissionOverrides, roleAssignments, rolePermissions, users } from '../db/schema';
import { ConflictError } from '../errors';
import { ROLE_MANAGE_PERMISSION, resolverFor } from './grants';
import { isDemoActor, type Resource } from './resolve';

const ROLE_MANAGERS_LOCK = 'role-managers';
const MANAGE: readonly string[] = [ROLE_MANAGE_PERMISSION];
const SERVER: Resource = { kind: 'server' };

export async function holdRoleManagers(tx: AppHandle): Promise<void> {
  await lockKey(tx, ROLE_MANAGERS_LOCK);
}

export async function hasRoleManager(
  tx: AppHandle,
  leaving?: string,
  needs = MANAGE
): Promise<boolean> {
  const activeAccount = and(isNull(users.pendingApprovalAt), isNull(users.disabledAt));
  const viaRoles = tx
    .select({ userId: roleAssignments.userId })
    .from(roleAssignments)
    .innerJoin(rolePermissions, eq(rolePermissions.roleId, roleAssignments.roleId))
    .innerJoin(users, and(eq(users.id, roleAssignments.userId), activeAccount))
    .where(
      and(isNull(roleAssignments.scopeId), eq(rolePermissions.permission, ROLE_MANAGE_PERMISSION))
    );
  const viaOverrides = tx
    .select({ userId: permissionOverrides.userId })
    .from(permissionOverrides)
    .innerJoin(users, and(eq(users.id, permissionOverrides.userId), activeAccount))
    .where(
      and(
        eq(permissionOverrides.scope, 'server'),
        eq(permissionOverrides.permission, ROLE_MANAGE_PERMISSION),
        eq(permissionOverrides.effect, 'allow')
      )
    );
  const holders = await viaRoles.union(viaOverrides);
  const candidates = [...new Set(holders.map((row) => row.userId))]
    .filter((userId) => userId !== leaving && !isDemoActor({ userId, disabled: false }))
    .sort();
  for (const userId of candidates) {
    const resolver = await resolverFor(userId, [SERVER], tx);
    if (needs.every((permission) => resolver.can(permission, SERVER).allow)) return true;
  }
  return false;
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
