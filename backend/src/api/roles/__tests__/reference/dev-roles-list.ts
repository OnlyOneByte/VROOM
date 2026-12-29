import { and, eq, or } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../../../app-context';
import type { AppHandle } from '../../../../db/handle';
import { type Role, rolePermissions, roles } from '../../../../db/schema';
import { changeTracker, requireAuth } from '../../../../middleware';
import { enforce } from '../../../../permissions/authorize';
import {
  loadResolver,
  ROLE_MANAGE_PERMISSION,
  requestResolver,
} from '../../../../permissions/grants';
import type { Resource } from '../../../../permissions/resolve';
import type { RoleScope } from '../../../../permissions/roles';
import { zValidator } from '../../../../utils/validation';
import * as repo from '../../repository';

export const DEV_REFERENCE_SHA = '3b5b51bc8f8f543abff45b7d32b7a457a48b1273';

const SCOPES = ['server', 'vehicle'] as const;
const SERVER: Resource = { kind: 'server' };

async function permissionsOf(db: AppHandle, roleId: string): Promise<string[]> {
  const rows = await db
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.permission);
}

async function roleView(db: AppHandle, role: Role) {
  const { id, scope, key, name, color, builtIn, ownerUserId } = role;
  const permissions = await permissionsOf(db, id);
  return { id, scope, key, name, color, builtIn, ownerUserId, permissions };
}

function requireRoleManager(c: Context): null {
  enforce(requestResolver(c).can(ROLE_MANAGE_PERMISSION, SERVER), 'Role');
  return null;
}

function requireLibrary(c: Context): string {
  const userId = c.get('user').id;
  enforce(requestResolver(c).can('account.roles.manage', { kind: 'account', userId }), 'Role');
  return userId;
}

function visibleRoles(c: Context, scope: RoleScope) {
  if (scope === 'server') {
    requireRoleManager(c);
    return eq(roles.scope, 'server');
  }
  return and(
    eq(roles.scope, 'vehicle'),
    or(eq(roles.builtIn, true), eq(roles.ownerUserId, requireLibrary(c)))
  );
}

const loadRoleScopes: MiddlewareHandler = async (c, next) => {
  const scopeId = c.req.query('scopeId');
  await loadResolver(c, scopeId ? [{ kind: 'vehicle', vehicleId: scopeId }] : []);
  await next();
};

export const devRoleRoutes = new Hono();
devRoleRoutes.use('*', requireAuth);
devRoleRoutes.use('*', changeTracker);
devRoleRoutes.use('*', loadRoleScopes);

devRoleRoutes.get('/', zValidator('query', z.object({ scope: z.enum(SCOPES) })), async (c) => {
  const { scope } = c.req.valid('query');
  const db = appContext().asyncDb;
  const rows = await repo.listRoles(db, visibleRoles(c, scope));
  const holders = await repo.holdersOf(db, scope, c.get('user').id);
  const data = [];
  for (const row of rows) {
    data.push({ ...(await roleView(db, row)), holders: holders.get(row.id) ?? 0 });
  }
  return c.json({ success: true, data });
});
