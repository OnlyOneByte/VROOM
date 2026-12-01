import { and, count, eq, gt, isNull, max, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import type { AsyncHandle } from '../../db/async-sqlite';
import { firstRow } from '../../db/first-row';
import {
  expenses,
  pushSubscriptions,
  roleAssignments,
  roles,
  sessions,
  userProviders,
  users,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, type ResourceOf } from '../../permissions/authorize';
import { keepingARoleManager, ROLE_MANAGE_PERMISSION, resolverFor } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { commonSchemas, zValidator } from '../../utils/validation';
import { recordAudit } from '../audit/audit-log';
import { recordAccountEvent } from '../auth/account-events';
import { DEMO_USER_ID } from '../auth/demo-account';

const SERVER_RESOURCE: Resource = { kind: 'server' };
const SERVER: ResourceOf = () => SERVER_RESOURCE;
const USERS_MANAGE_PERMISSION = 'server.users.manage';

type AccountStatus = 'active' | 'disabled' | 'waiting';

function statusOf(user: {
  disabledAt: Date | null;
  pendingApprovalAt: Date | null;
}): AccountStatus {
  if (user.disabledAt) return 'disabled';
  if (user.pendingApprovalAt) return 'waiting';
  return 'active';
}

function countsBy<T extends { userId: string }>(rows: T[], pick: (row: T) => number | null) {
  return new Map(rows.map((row) => [row.userId, pick(row)]));
}

export async function listAccounts(db: AsyncHandle) {
  const accounts = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      disabledAt: users.disabledAt,
      pendingApprovalAt: users.pendingApprovalAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(ne(users.id, DEMO_USER_ID))
    .orderBy(users.createdAt, users.id);
  const serverRoles = await db
    .select({ userId: roleAssignments.userId, name: roles.name })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(and(isNull(roleAssignments.scopeId), eq(roles.scope, 'server')))
    .orderBy(roles.name);
  const vehicleCounts = await db
    .select({ userId: vehicles.userId, n: count() })
    .from(vehicles)
    .groupBy(vehicles.userId);
  const expenseCounts = await db
    .select({ userId: vehicles.userId, n: count() })
    .from(expenses)
    .innerJoin(vehicles, eq(vehicles.id, expenses.vehicleId))
    .groupBy(vehicles.userId);
  const lastSeen = await db
    .select({ userId: sessions.userId, at: max(sessions.lastSeenAt) })
    .from(sessions)
    .groupBy(sessions.userId);
  const sharedCounts = await db
    .select({ userId: vehicleShares.sharedWithId, n: count() })
    .from(vehicleShares)
    .where(eq(vehicleShares.status, 'accepted'))
    .groupBy(vehicleShares.sharedWithId);
  const liveSessions = await db
    .select({ userId: sessions.userId, n: count() })
    .from(sessions)
    .where(gt(sessions.expiresAt, Math.floor(Date.now() / 1000)))
    .groupBy(sessions.userId);
  const methods = await db
    .selectDistinct({ userId: userProviders.userId, type: userProviders.providerType })
    .from(userProviders)
    .where(eq(userProviders.domain, 'auth'))
    .orderBy(userProviders.providerType);

  const vehiclesOf = countsBy(vehicleCounts, (row) => row.n);
  const expensesOf = countsBy(expenseCounts, (row) => row.n);
  const seenOf = countsBy(lastSeen, (row) => row.at);
  const sharedOf = new Map(sharedCounts.map((row) => [row.userId, row.n]));
  const sessionsOf = countsBy(liveSessions, (row) => row.n);
  return accounts.map((account) => {
    const seen = seenOf.get(account.id);
    return {
      id: account.id,
      email: account.email,
      displayName: account.displayName,
      roles: serverRoles.filter((row) => row.userId === account.id).map((row) => row.name),
      status: statusOf(account),
      createdAt: account.createdAt?.toISOString() ?? null,
      lastSeenAt: seen ? new Date(Number(seen) * 1000).toISOString() : null,
      vehicleCount: Number(vehiclesOf.get(account.id) ?? 0),
      expenseCount: Number(expensesOf.get(account.id) ?? 0),
      sharedVehicleCount: Number(sharedOf.get(account.id) ?? 0),
      sessionCount: Number(sessionsOf.get(account.id) ?? 0),
      signInMethods: methods.filter((row) => row.userId === account.id).map((row) => row.type),
    };
  });
}

async function targetAccount(tx: AsyncHandle, id: string) {
  const user = await tx
    .select({ id: users.id, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, id))
    .then(firstRow);
  if (!user || user.id === DEMO_USER_ID) throw new NotFoundError('Account');
  return user;
}

async function actorCanManageRoles(tx: AsyncHandle, actorId: string): Promise<boolean> {
  const actor = await resolverFor(actorId, [SERVER_RESOURCE], tx);
  if (!actor.can(USERS_MANAGE_PERMISSION, SERVER_RESOURCE).allow) {
    throw new ForbiddenError("You don't have permission to do that");
  }
  return actor.can(ROLE_MANAGE_PERMISSION, SERVER_RESOURCE).allow;
}

async function refuseOutranking(
  tx: AsyncHandle,
  actorId: string,
  targetId: string,
  refusal: string
): Promise<void> {
  if (await actorCanManageRoles(tx, actorId)) return;
  const target = await resolverFor(targetId, [SERVER_RESOURCE], tx);
  if (target.can(ROLE_MANAGE_PERMISSION, SERVER_RESOURCE).allow) throw new ForbiddenError(refusal);
}

export const adminUserRoutes = new Hono();
adminUserRoutes.use('*', requireAuth);
adminUserRoutes.use('*', changeTracker);

adminUserRoutes.get('/users', authorize(SERVER), async (c) =>
  c.json({ success: true, data: await listAccounts(appContext().asyncDb) })
);

adminUserRoutes.post(
  '/users/:id/disable',
  authorize(SERVER),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const actorId = c.get('user').id;
    const { id } = c.req.valid('param');
    if (id === actorId) throw new ConflictError("You can't turn off your own account");
    const ended = await keepingARoleManager(
      appContext().asyncDb,
      async (tx) => {
        const user = await targetAccount(tx, id);
        await refuseOutranking(
          tx,
          actorId,
          user.id,
          'Only someone who can manage roles can turn off this account'
        );
        if (user.disabledAt) return null;
        await tx
          .update(users)
          .set({ disabledAt: new Date(), updatedAt: new Date() })
          .where(eq(users.id, user.id));
        const endedSessions = await tx
          .delete(sessions)
          .where(eq(sessions.userId, user.id))
          .returning({ id: sessions.id });
        await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id));
        await recordAudit(tx, {
          action: 'account.disabled',
          actorUserId: actorId,
          targetType: 'user',
          targetId: user.id,
        });
        return endedSessions.length;
      },
      "You can't turn off the last account that can manage roles"
    );
    if (ended !== null) await recordAccountEvent(id, 'account_disabled', { count: ended });
    return c.json({ success: true, data: { id, status: 'disabled' } });
  }
);

adminUserRoutes.post(
  '/users/:id/enable',
  authorize(SERVER),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const actorId = c.get('user').id;
    const { id } = c.req.valid('param');
    const changed = await appContext().asyncDb.transaction(async (tx) => {
      const user = await targetAccount(tx, id);
      if (!user.disabledAt) return false;
      await tx
        .update(users)
        .set({ disabledAt: null, updatedAt: new Date() })
        .where(eq(users.id, user.id));
      await refuseOutranking(
        tx,
        actorId,
        user.id,
        'Only someone who can manage roles can turn this account back on'
      );
      await recordAudit(tx, {
        action: 'account.enabled',
        actorUserId: actorId,
        targetType: 'user',
        targetId: user.id,
      });
      return true;
    });
    if (changed) await recordAccountEvent(id, 'account_enabled');
    return c.json({ success: true, data: { id, status: 'active' } });
  }
);

adminUserRoutes.post(
  '/users/:id/sessions/end',
  authorize(SERVER),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const actorId = c.get('user').id;
    const { id } = c.req.valid('param');
    if (id === actorId) {
      throw new ConflictError('To sign yourself out everywhere, use Sessions on your profile');
    }
    const ended = await appContext().asyncDb.transaction(async (tx) => {
      const user = await targetAccount(tx, id);
      await refuseOutranking(
        tx,
        actorId,
        user.id,
        'Only someone who can manage roles can sign this account out'
      );
      const endedSessions = await tx
        .delete(sessions)
        .where(eq(sessions.userId, user.id))
        .returning({ id: sessions.id });
      if (endedSessions.length === 0) return 0;
      await recordAudit(tx, {
        action: 'account.sessions_ended',
        actorUserId: actorId,
        targetType: 'user',
        targetId: user.id,
        details: { count: endedSessions.length },
      });
      return endedSessions.length;
    });
    if (ended > 0) await recordAccountEvent(id, 'signed_out_by_admin', { count: ended });
    return c.json({ success: true, data: { id, ended } });
  }
);
