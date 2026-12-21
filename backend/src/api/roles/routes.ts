import { and, eq, or } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { type Role, roles } from '../../db/schema';
import {
  ConflictError,
  ForbiddenError,
  isUniqueConstraintError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, enforce, type ResourceOf } from '../../permissions/authorize';
import {
  isVehicleMember,
  keepingARoleManager,
  loadResolver,
  memberAccessFromRows,
  ROLE_MANAGE_PERMISSION,
  refuseOverManager,
  refuseUngrantable,
  refuseUnheld,
  requestResolver,
} from '../../permissions/grants';
import { PERMISSION_REGISTRY } from '../../permissions/registry';
import type { Resource } from '../../permissions/resolve';
import { DEMO_ROLE_KEY, type RoleScope } from '../../permissions/roles';
import { readJsonBody } from '../../utils/request-body';
import { commonSchemas, zValidator } from '../../utils/validation';
import { type AuditEntry, recordAudit } from '../audit/audit-log';
import { DEMO_USER_ID } from '../auth/demo-account';
import * as repo from './repository';

const SCOPES = ['server', 'vehicle'] as const;
const SERVER: Resource = { kind: 'server' };
const VEHICLE_PERMISSIONS = PERMISSION_REGISTRY.list.filter((d) => d.scope === 'vehicle');

function scopedResource(scopeId: string | null | undefined): Resource {
  return scopeId ? { kind: 'vehicle', vehicleId: scopeId } : SERVER;
}

const assignmentResource: ResourceOf = async (c) =>
  scopedResource(
    c.req.method === 'POST'
      ? (await readJsonBody<{ scopeId?: string | null }>(c)).scopeId
      : c.req.query('scopeId')
  );

const overrideResource: ResourceOf = async (c) => {
  const target =
    c.req.method === 'PUT'
      ? await readJsonBody<{ scope?: string; scopeId?: string | null }>(c)
      : { scope: c.req.query('scope'), scopeId: c.req.query('scopeId') };
  return scopedResource(target.scope === 'vehicle' ? target.scopeId : null);
};

function inTransaction<T>(work: (tx: AppHandle) => Promise<T>): Promise<T> {
  return appContext().asyncDb.transaction(work);
}

function auditServerScope(tx: AppHandle, scope: RoleScope, entry: AuditEntry): Promise<void> {
  return scope === 'server' ? recordAudit(tx, entry) : Promise.resolve();
}

function writeAt<T>(
  tx: AppHandle,
  scope: RoleScope,
  change: (tx: AppHandle) => Promise<T>
): Promise<T> {
  return scope === 'server' ? keepingARoleManager(appContext().asyncDb, change) : change(tx);
}

async function roleView(db: AppHandle, role: Role) {
  const { id, scope, key, name, color, builtIn, ownerUserId } = role;
  const permissions = await repo.permissionsOf(db, id);
  return { id, scope, key, name, color, builtIn, ownerUserId, permissions };
}

async function findRole(db: AppHandle, id: string): Promise<Role> {
  const role = await repo.findRole(db, id);
  if (!role) throw new NotFoundError('Role');
  return role;
}

interface Authority {
  scopeId: string | null;
  ownerId: string | null;
  holds: (permission: string) => boolean;
}

async function authorityAt(
  c: Context,
  db: AppHandle,
  scope: RoleScope,
  scopeId: string | null | undefined
): Promise<Authority> {
  const resolver = requestResolver(c);
  if (scope === 'server') {
    if (scopeId) throw new ValidationError('A server role or override takes no scopeId');
    enforce(resolver.can(ROLE_MANAGE_PERMISSION, SERVER), 'Role');
    return { scopeId: null, ownerId: null, holds: (p) => resolver.can(p, SERVER).allow };
  }
  if (!scopeId) throw new ValidationError('A vehicle role or override needs the vehicle id');
  const vehicle: Resource = { kind: 'vehicle', vehicleId: scopeId };
  enforce(resolver.can('vehicle.share.manage', vehicle), 'Vehicle');
  return {
    scopeId,
    ownerId: await repo.vehicleOwnerId(db, scopeId),
    holds: (p) => resolver.can(p, vehicle).allow,
  };
}

function managerGuard(c: Context, authority: Authority, targetId: string) {
  return {
    vehicleId: authority.scopeId,
    ownerId: authority.ownerId,
    actorId: c.get('user').id,
    targetId,
  };
}

function refuseOverOwner(c: Context, authority: Authority, setBy: string | null | undefined) {
  if (authority.ownerId && setBy === authority.ownerId && c.get('user').id !== authority.ownerId) {
    throw new ForbiddenError('Only the owner can change what the owner set');
  }
}

function refuseDemoTarget(userId: string): void {
  if (userId === DEMO_USER_ID) {
    throw new ValidationError("The demo garage account's roles and overrides cannot be changed");
  }
}

async function requireTarget(db: AppHandle, authority: Authority, userId: string) {
  refuseDemoTarget(userId);
  if (authority.scopeId) {
    if (!(await isVehicleMember(db, authority.scopeId, userId))) throw new NotFoundError('Member');
    return;
  }
  if (!(await repo.userExists(db, userId))) throw new NotFoundError('User');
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

async function refuseTakenName(
  db: AppHandle,
  scope: RoleScope,
  ownerUserId: string | null,
  name: string,
  exceptId?: string
): Promise<void> {
  if (await repo.roleNameTaken(db, scope, ownerUserId, name, exceptId)) {
    throw new ConflictError('A role with this name already exists');
  }
}

function holdsForRole(c: Context, scope: RoleScope): (permission: string) => boolean {
  if (scope === 'vehicle') return () => true;
  const resolver = requestResolver(c);
  return (p) => resolver.can(p, SERVER).allow;
}

const colorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #4f46e5')
  .nullish();
const permissionList = z.array(z.string().min(1)).max(PERMISSION_REGISTRY.list.length);

const createRoleSchema = z.strictObject({
  scope: z.enum(SCOPES),
  name: z.string().trim().min(1).max(50),
  color: colorSchema,
  permissions: permissionList.default([]),
  copyFrom: z.string().min(1).optional(),
});

const updateRoleSchema = z.strictObject({
  name: z.string().trim().min(1).max(50).optional(),
  color: colorSchema,
});

const loadRoleScopes: MiddlewareHandler = async (c, next) => {
  const scopeId = c.req.query('scopeId');
  await loadResolver(c, scopeId ? [{ kind: 'vehicle', vehicleId: scopeId }] : []);
  await next();
};

export const roleRoutes = new Hono();
roleRoutes.use('*', requireAuth);
roleRoutes.use('*', changeTracker);
roleRoutes.use('*', loadRoleScopes);

roleRoutes.get('/', zValidator('query', z.object({ scope: z.enum(SCOPES) })), async (c) => {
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

roleRoutes.post('/', zValidator('json', createRoleSchema), async (c) => {
  const { scope, name, color, copyFrom } = c.req.valid('json');
  const ownerUserId = scope === 'vehicle' ? requireLibrary(c) : requireRoleManager(c);
  const data = await inTransaction(async (tx) => {
    const copied = copyFrom ? await roleFor(c, tx, copyFrom, false) : null;
    if (copied) refuseDemoRole(copied, 'given out');
    if (copied && copied.scope !== scope) {
      throw new ValidationError('A role can only be copied into a role of the same scope');
    }
    const permissions = [
      ...new Set([
        ...(copied ? await repo.permissionsOf(tx, copied.id) : []),
        ...c.req.valid('json').permissions,
      ]),
    ];
    refuseUngrantable(scope, permissions);
    refuseUnheld(permissions, holdsForRole(c, scope));
    await refuseTakenName(tx, scope, ownerUserId, name);
    const created = await repo.insertRole(
      tx,
      { scope, name, color: color ?? null, ownerUserId },
      permissions
    );
    await auditServerScope(tx, scope, {
      action: 'role.created',
      actorUserId: c.get('user').id,
      targetType: 'role',
      targetId: created.id,
      details: { permissionCount: permissions.length, roleName: created.name },
    });
    return roleView(tx, created);
  });
  return c.json({ success: true, data }, 201);
});

roleRoutes.patch(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateRoleSchema),
  async (c) => {
    const data = await inTransaction(async (tx) => {
      const role = await roleFor(c, tx, c.req.valid('param').id, true);
      const { name } = c.req.valid('json');
      if (name) await refuseTakenName(tx, role.scope, role.ownerUserId, name, role.id);
      const updated = await repo.updateRole(tx, role.id, c.req.valid('json'));
      return roleView(tx, updated ?? role);
    });
    return c.json({ success: true, data });
  }
);

roleRoutes.delete('/:id', zValidator('param', commonSchemas.idParam), async (c) => {
  await inTransaction(async (tx) => {
    const role = await roleFor(c, tx, c.req.valid('param').id, true);
    await writeAt(tx, role.scope, (write) => repo.deleteRole(write, role.id));
    await auditServerScope(tx, role.scope, {
      action: 'role.deleted',
      actorUserId: c.get('user').id,
      targetType: 'role',
      targetId: role.id,
      details: { roleName: role.name },
    });
  });
  return c.json({ success: true, message: 'Role deleted' });
});

roleRoutes.get('/:id/permissions', zValidator('param', commonSchemas.idParam), async (c) => {
  const db = appContext().asyncDb;
  const role = await roleFor(c, db, c.req.valid('param').id, false);
  return c.json({ success: true, data: { permissions: await repo.permissionsOf(db, role.id) } });
});

roleRoutes.put(
  '/:id/permissions',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', z.strictObject({ permissions: permissionList })),
  async (c) => {
    const permissions = [...new Set(c.req.valid('json').permissions)];
    await inTransaction(async (tx) => {
      const role = await roleFor(c, tx, c.req.valid('param').id, true);
      const current = new Set(await repo.permissionsOf(tx, role.id));
      const added = permissions.filter((p) => !current.has(p));
      const removed = [...current].filter((p) => !permissions.includes(p));
      refuseUngrantable(role.scope, permissions);
      refuseUnheld(added, holdsForRole(c, role.scope));
      await writeAt(tx, role.scope, (write) =>
        repo.replacePermissions(write, role.id, permissions)
      );
      if (added.length === 0 && removed.length === 0) return;
      await auditServerScope(tx, role.scope, {
        action: 'role.permissions_changed',
        actorUserId: c.get('user').id,
        targetType: 'role',
        targetId: role.id,
        details: { added: added.join(','), removed: removed.join(','), roleName: role.name },
      });
    });
    return c.json({ success: true, data: { permissions } });
  }
);

const assignmentSchema = z.object({
  userId: z.string().min(1),
  roleId: z.string().min(1),
  scopeId: z.string().min(1).nullish(),
});

type AssignmentChange = 'given out' | 'removed';

function refuseDemoRole(role: Role, change: AssignmentChange): void {
  if (role.builtIn && role.key === DEMO_ROLE_KEY) {
    throw new ValidationError(`The Demo role belongs to the demo garage and cannot be ${change}`);
  }
}

async function assignable(
  c: Context,
  tx: AppHandle,
  input: z.infer<typeof assignmentSchema>,
  change: AssignmentChange
) {
  const role = await findRole(tx, input.roleId);
  refuseDemoRole(role, change);
  const authority = await authorityAt(c, tx, role.scope, input.scopeId);
  if (role.scope === 'vehicle' && !role.builtIn && role.ownerUserId !== authority.ownerId) {
    throw new NotFoundError('Role');
  }
  await requireTarget(tx, authority, input.userId);
  const permissions = await repo.permissionsOf(tx, role.id);
  refuseUnheld(permissions, authority.holds);
  await refuseOverManager(tx, managerGuard(c, authority, input.userId), permissions);
  return { role, scopeId: authority.scopeId, authority };
}

export const assignmentRoutes = new Hono();
assignmentRoutes.use('*', requireAuth);
assignmentRoutes.use('*', changeTracker);
assignmentRoutes.use('*', loadRoleScopes);

assignmentRoutes.post(
  '/',
  zValidator('json', assignmentSchema),
  authorize(assignmentResource),
  async (c) => {
    const input = c.req.valid('json');
    try {
      const created = await inTransaction(async (tx) => {
        const { role, scopeId } = await assignable(c, tx, input, 'given out');
        const row = await repo.insertAssignment(tx, {
          userId: input.userId,
          roleId: role.id,
          scopeId,
          grantedBy: c.get('user').id,
        });
        await auditServerScope(tx, role.scope, {
          action: 'role.assigned',
          actorUserId: c.get('user').id,
          targetType: 'user',
          targetId: input.userId,
          details: { roleId: role.id, roleName: role.name },
        });
        return row;
      });
      return c.json({ success: true, data: created }, 201);
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new ConflictError('They already hold this role');
      throw error;
    }
  }
);

assignmentRoutes.delete(
  '/',
  zValidator('query', assignmentSchema),
  authorize(assignmentResource),
  async (c) => {
    const input = c.req.valid('query');
    await inTransaction(async (tx) => {
      const { role, scopeId, authority } = await assignable(c, tx, input, 'removed');
      const where = repo.assignmentWhere(input.userId, role.id, scopeId);
      const existing = await repo.findAssignment(tx, where);
      if (!existing) throw new NotFoundError('Role assignment');
      refuseOverOwner(c, authority, existing.grantedBy);
      await writeAt(tx, role.scope, (write) => repo.deleteAssignments(write, where));
      await auditServerScope(tx, role.scope, {
        action: 'role.removed',
        actorUserId: c.get('user').id,
        targetType: 'user',
        targetId: input.userId,
        details: { roleId: role.id, roleName: role.name },
      });
    });
    return c.json({ success: true, message: 'Role removed' });
  }
);

const overrideTargetSchema = z.object({
  userId: z.string().min(1),
  scope: z.enum(SCOPES),
  scopeId: z.string().min(1).nullish(),
});

export const overrideRoutes = new Hono();
overrideRoutes.use('*', requireAuth);
overrideRoutes.use('*', changeTracker);
overrideRoutes.use('*', loadRoleScopes);

overrideRoutes.get('/', zValidator('query', overrideTargetSchema), async (c) => {
  const { userId, scope, scopeId } = c.req.valid('query');
  const db = appContext().asyncDb;
  if (userId !== c.get('user').id) {
    await requireTarget(db, await authorityAt(c, db, scope, scopeId), userId);
  }
  const rows = await repo.findOverrides(
    db,
    repo.overrideWhere(scope, userId, scope === 'server' ? null : (scopeId ?? null))
  );
  return c.json({ success: true, data: rows });
});

overrideRoutes.put(
  '/',
  zValidator(
    'json',
    overrideTargetSchema.extend({
      permission: z.string().min(1),
      effect: z.enum(['allow', 'deny']),
    })
  ),
  authorize(overrideResource),
  async (c) => {
    const { userId, scope, scopeId, permission, effect } = c.req.valid('json');
    const saved = await inTransaction(async (tx) => {
      const authority = await authorityAt(c, tx, scope, scopeId);
      await requireTarget(tx, authority, userId);
      refuseUngrantable(scope, [permission]);
      refuseUnheld([permission], authority.holds);
      await refuseOverManager(
        tx,
        managerGuard(c, authority, userId),
        effect === 'allow' ? [permission] : []
      );
      const where = repo.overrideOf(scope, userId, authority.scopeId, permission);
      const existing = await repo.findOverride(tx, where);
      refuseOverOwner(c, authority, existing?.setBy);
      const row = await writeAt(tx, scope, (write) =>
        repo.replaceOverride(write, where, {
          userId,
          scope,
          scopeId: authority.scopeId,
          permission,
          effect,
          setBy: c.get('user').id,
        })
      );
      await auditServerScope(tx, scope, {
        action: 'override.set',
        actorUserId: c.get('user').id,
        targetType: 'user',
        targetId: userId,
        details: { permission, effect },
      });
      return row;
    });
    return c.json({ success: true, data: saved });
  }
);

overrideRoutes.delete(
  '/',
  zValidator('query', overrideTargetSchema.extend({ permission: z.string().min(1) })),
  authorize(overrideResource),
  async (c) => {
    const { userId, scope, scopeId, permission } = c.req.valid('query');
    refuseDemoTarget(userId);
    await inTransaction(async (tx) => {
      const authority = await authorityAt(c, tx, scope, scopeId);
      refuseUnheld([permission], authority.holds);
      await refuseOverManager(tx, managerGuard(c, authority, userId), []);
      const where = repo.overrideOf(scope, userId, authority.scopeId, permission);
      const existing = await repo.findOverride(tx, where);
      if (!existing) throw new NotFoundError('Override');
      refuseOverOwner(c, authority, existing.setBy);
      await writeAt(tx, scope, (write) => repo.deleteOverrides(write, where));
      await auditServerScope(tx, scope, {
        action: 'override.cleared',
        actorUserId: c.get('user').id,
        targetType: 'user',
        targetId: userId,
        details: { permission },
      });
    });
    return c.json({ success: true, message: 'Override removed' });
  }
);

export async function vehiclePeople(c: Context) {
  const vehicle = { kind: 'vehicle' as const, vehicleId: c.req.param('id') ?? '' };
  const caller = requestResolver(c);
  enforce(caller.can('vehicle.share.read', vehicle), 'Vehicle');
  const detailed = caller.can('vehicle.share.manage', vehicle).allow;
  const callerId = c.get('user').id;
  const people = await peopleOn(appContext().asyncDb, vehicle, detailed, callerId);
  return c.json({ success: true, data: people });
}

async function peopleRows(db: AppHandle, vehicleId: string, withAccess: boolean) {
  const rows = await repo.peopleRowsOn(db, vehicleId, withAccess);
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

async function peopleOn(
  db: AppHandle,
  vehicle: Resource & { kind: 'vehicle' },
  detailed: boolean,
  callerId: string
) {
  const { vehicleId } = vehicle;
  const { ownerId, persons, roleRows, overrideRows, rows } = await peopleRows(
    db,
    vehicleId,
    detailed
  );
  const owner = ownerId ? { id: ownerId } : undefined;
  const personIds = persons.map((person) => person.id);
  const rolesOf = (userId: string) =>
    roleRows.filter((row) => row.userId === userId).map(({ userId: _userId, ...role }) => role);
  const people = [];
  if (!detailed) {
    for (const person of persons) {
      people.push({
        displayName: person.displayName,
        owner: person.id === owner?.id,
        you: person.id === callerId,
        roles: rolesOf(person.id).map(({ name }) => ({ name })),
      });
    }
    return people;
  }
  const { resolvers } = await memberAccessFromRows(rows, personIds, [vehicleId]);
  for (const person of persons) {
    const owned = person.id === owner?.id;
    const heldRoles = rolesOf(person.id);
    const resolver = resolvers.get(person.id);
    if (!resolver) continue;
    const overrides = overrideRows
      .filter((row) => row.userId === person.id)
      .map(({ permission, effect }) => ({ permission, effect }));
    people.push({
      userId: person.id,
      displayName: person.displayName,
      owner: owned,
      you: person.id === callerId,
      roles: heldRoles,
      overrides,
      permissions: VEHICLE_PERMISSIONS.flatMap(({ id }) => {
        const decision = resolver.can(id, vehicle);
        return decision.allow
          ? [{ permission: id, via: decision.via, roleIds: decision.roleIds }]
          : [];
      }),
    });
  }
  return people;
}
