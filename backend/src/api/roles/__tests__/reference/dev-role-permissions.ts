import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { type Context, Hono } from 'hono';
import { appContext } from '../../../../app-context';
import { firstRow } from '../../../../db/first-row';
import type { AppHandle } from '../../../../db/handle';
import { type Role, rolePermissions, roles } from '../../../../db/schema';
import { ForbiddenError, NotFoundError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import { enforce } from '../../../../permissions/authorize';
import {
  loadResolver,
  ROLE_MANAGE_PERMISSION,
  requestResolver,
} from '../../../../permissions/grants';
import type { Resource } from '../../../../permissions/resolve';
import { commonSchemas, zValidator } from '../../../../utils/validation';

export const DEV_REFERENCE_SHA = 'ba182e2f947e0d9758929c6f8ad1a54d5bb4fdd9';

const SERVER: Resource = { kind: 'server' };

async function permissionsOf(db: AppHandle, roleId: string): Promise<string[]> {
  const rows = await db
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, roleId));
  return rows.map((row) => row.permission);
}

function findRepoRole(db: AppHandle, id: string): Promise<Role | undefined> {
  return db.select().from(roles).where(eq(roles.id, id)).then(firstRow);
}

async function findRole(db: AppHandle, id: string): Promise<Role> {
  const role = await findRepoRole(db, id);
  if (!role) throw new NotFoundError('Role');
  return role;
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

async function roleFor(c: Context, db: AppHandle, id: string, change: boolean): Promise<Role> {
  const role = await findRole(db, id);
  if (role.scope === 'server') {
    requireRoleManager(c);
  } else if (requireLibrary(c) !== role.ownerUserId && !role.builtIn) {
    throw new NotFoundError('Role');
  }
  if (change && role.builtIn) {
    throw new ForbiddenError("Built-in roles can't be changed. Duplicate one instead");
  }
  return role;
}

const loadRoleScopes: MiddlewareHandler = async (c, next) => {
  const scopeId = c.req.query('scopeId');
  await loadResolver(c, scopeId ? [{ kind: 'vehicle', vehicleId: scopeId }] : []);
  await next();
};

export const devRolePermissionRoutes = new Hono();
devRolePermissionRoutes.use('*', requireAuth);
devRolePermissionRoutes.use('*', changeTracker);
devRolePermissionRoutes.use('*', loadRoleScopes);

devRolePermissionRoutes.get(
  '/:id/permissions',
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const db = appContext().asyncDb;
    const role = await roleFor(c, db, c.req.valid('param').id, false);
    return c.json({ success: true, data: { permissions: await permissionsOf(db, role.id) } });
  }
);
