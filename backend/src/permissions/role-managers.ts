import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { AppDb, AppHandle, AppTx } from '../db/handle';
import { lockKey } from '../db/row-locks';
import { permissionOverrides, roleAssignments, rolePermissions, users } from '../db/schema';
import { ConflictError } from '../errors';
import { ROLE_MANAGE_PERMISSION, resolverFor } from './grants';
import { isDemoActor, type Resource } from './resolve';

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
  asyncDb: AppDb,
  change: (tx: AppTx) => Promise<T>,
  refusal = 'At least one person must keep the permission to manage roles'
): Promise<T> {
  return asyncDb.transaction(async (tx) => {
    await lockKey(tx, 'role-managers');
    const before = await roleManagerCount(tx);
    const result = await change(tx);
    if (before > 0 && (await roleManagerCount(tx)) === 0) {
      throw new ConflictError(refusal);
    }
    return result;
  });
}
