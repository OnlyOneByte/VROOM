import { and, eq, inArray, isNotNull, isNull, ne, type SQL, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import { firstRow } from '../../db/first-row';
import type { AppHandle } from '../../db/handle';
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
import { authorize, serverResource } from '../../permissions/authorize';
import { ROLE_MANAGE_PERMISSION, resolverFor } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { keepingARoleManager } from '../../permissions/role-managers';
import { commonSchemas, zValidator } from '../../utils/validation';
import { recordAudit } from '../audit/audit-log';
import { recordAccountEvent } from '../auth/account-events';
import { DEMO_USER_ID } from '../auth/demo-account';

const SERVER_RESOURCE: Resource = { kind: 'server' };
const SERVER = serverResource;
const USERS_MANAGE_PERMISSION = 'server.users.manage';
const ADMIN_ROLE_KEY = 'admin';

type AccountStatus = 'active' | 'disabled' | 'waiting';

function statusOf(user: {
  disabledAt: Date | null;
  pendingApprovalAt: Date | null;
}): AccountStatus {
  if (user.disabledAt) return 'disabled';
  if (user.pendingApprovalAt) return 'waiting';
  return 'active';
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function countOf(query: SQL): SQL<number> {
  return sql<number>`(${query})`.mapWith(Number);
}

function accountRows(db: AppHandle) {
  const now = nowSeconds();
  return db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      disabledAt: users.disabledAt,
      pendingApprovalAt: users.pendingApprovalAt,
      createdAt: users.createdAt,
      role: roles.name,
      roleKey: roles.key,
      method: userProviders.providerType,
      vehicleCount: countOf(
        sql`select count(*) from ${vehicles} where ${vehicles.userId} = ${users.id}`
      ),
      expenseCount: countOf(
        sql`select count(*) from ${expenses} inner join ${vehicles} on ${vehicles.id} = ${expenses.vehicleId} where ${vehicles.userId} = ${users.id}`
      ),
      sharedVehicleCount: countOf(
        sql`select count(*) from ${vehicleShares} where ${vehicleShares.sharedWithId} = ${users.id} and ${vehicleShares.status} = 'accepted'`
      ),
      sessionCount: countOf(
        sql`select count(*) from ${sessions} where ${sessions.userId} = ${users.id} and ${sessions.expiresAt} > ${now}`
      ),
      lastSeen: sql<
        number | null
      >`(select max(${sessions.lastSeenAt}) from ${sessions} where ${sessions.userId} = ${users.id})`,
    })
    .from(users)
    .leftJoin(
      roleAssignments,
      and(
        eq(roleAssignments.userId, users.id),
        isNull(roleAssignments.scopeId),
        inArray(
          roleAssignments.roleId,
          db.select({ id: roles.id }).from(roles).where(eq(roles.scope, 'server'))
        )
      )
    )
    .leftJoin(roles, eq(roles.id, roleAssignments.roleId))
    .leftJoin(
      userProviders,
      and(eq(userProviders.userId, users.id), eq(userProviders.domain, 'auth'))
    )
    .where(ne(users.id, DEMO_USER_ID))
    .orderBy(users.createdAt, users.id, roles.name, userProviders.providerType);
}

type AccountRow = Awaited<ReturnType<typeof accountRows>>[number];

function toAccount(row: AccountRow) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    roles: [] as string[],
    admin: false,
    status: statusOf(row),
    createdAt: row.createdAt?.toISOString() ?? null,
    lastSeenAt: row.lastSeen ? new Date(Number(row.lastSeen) * 1000).toISOString() : null,
    vehicleCount: row.vehicleCount,
    expenseCount: row.expenseCount,
    sharedVehicleCount: row.sharedVehicleCount,
    sessionCount: row.sessionCount,
    signInMethods: [] as string[],
  };
}

function addOnce(list: string[], value: string | null) {
  if (value !== null && !list.includes(value)) list.push(value);
}

export async function listAccounts(db: AppHandle) {
  const accounts = new Map<string, ReturnType<typeof toAccount>>();
  for (const row of await accountRows(db)) {
    const account = accounts.get(row.id) ?? toAccount(row);
    accounts.set(row.id, account);
    addOnce(account.roles, row.role);
    addOnce(account.signInMethods, row.method);
    if (row.roleKey === ADMIN_ROLE_KEY) account.admin = true;
  }
  return [...accounts.values()];
}

async function endSessions(tx: AppHandle, userId: string): Promise<number> {
  const now = nowSeconds();
  const ended = await tx
    .delete(sessions)
    .where(eq(sessions.userId, userId))
    .returning({ expiresAt: sessions.expiresAt });
  return ended.filter((session) => Number(session.expiresAt) > now).length;
}

async function targetAccount(tx: AppHandle, id: string) {
  const user = await tx
    .select({ id: users.id, disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, id))
    .then(firstRow);
  if (!user || user.id === DEMO_USER_ID) throw new NotFoundError('Account');
  return user;
}

async function actorCanManageRoles(tx: AppHandle, actorId: string): Promise<boolean> {
  const actor = await resolverFor(actorId, [SERVER_RESOURCE], tx);
  if (!actor.can(USERS_MANAGE_PERMISSION, SERVER_RESOURCE).allow) {
    throw new ForbiddenError("You don't have permission to do that");
  }
  return actor.can(ROLE_MANAGE_PERMISSION, SERVER_RESOURCE).allow;
}

async function refuseOutranking(
  tx: AppHandle,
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
        const endedSessions = await endSessions(tx, user.id);
        await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id));
        await recordAudit(tx, {
          action: 'account.disabled',
          actorUserId: actorId,
          targetType: 'user',
          targetId: user.id,
        });
        return endedSessions;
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
      const [enabled] = await tx
        .update(users)
        .set({ disabledAt: null, updatedAt: new Date() })
        .where(and(eq(users.id, user.id), isNotNull(users.disabledAt)))
        .returning({ id: users.id });
      if (!enabled) return false;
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
      const endedSessions = await endSessions(tx, user.id);
      if (endedSessions === 0) return 0;
      await recordAudit(tx, {
        action: 'account.sessions_ended',
        actorUserId: actorId,
        targetType: 'user',
        targetId: user.id,
        details: { count: endedSessions },
      });
      return endedSessions;
    });
    if (ended > 0) await recordAccountEvent(id, 'signed_out_by_admin', { count: ended });
    return c.json({ success: true, data: { id, ended } });
  }
);
