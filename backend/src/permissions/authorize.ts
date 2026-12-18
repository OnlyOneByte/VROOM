import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import { ForbiddenError, NotFoundError } from '../errors';
import { hasDeferredSession, resolveDeferredSession } from '../middleware/auth';
import { readJsonBody } from '../utils/request-body';
import { type ExpenseCars, isExpenseCars, loadResolver, requestResolver } from './grants';
import type { Decision, Resource } from './resolve';
import { isPublicRule, ROUTE_PERMISSIONS, type RouteRule } from './route-map';

export type ResourceOf = (c: Context) => Resource | Resource[] | Promise<Resource | Resource[]>;

export function enforce(decision: Decision, resource: string): void {
  if (decision.allow) return;
  if (decision.reason === 'not_found') throw new NotFoundError(resource);
  throw new ForbiddenError();
}

function labelOf(resource: Resource): string {
  return resource.kind === 'vehicle' ? 'Vehicle' : 'Resource';
}

export function requireCan(c: Context, permission: string, resource: Resource): void {
  enforce(requestResolver(c).can(permission, resource), labelOf(resource));
}

function requiredFor(rule: RouteRule, resource: Resource, entityType: string | undefined) {
  if (typeof rule === 'string') return [rule];
  if ('byScope' in rule) {
    return [resource.kind === 'vehicle' ? rule.byScope.vehicle : rule.byScope.server];
  }
  if ('byEntity' in rule) {
    const permissions = entityType ? rule.byEntity[entityType] : undefined;
    if (!permissions) throw new NotFoundError('Resource');
    return permissions;
  }
  return null;
}

export function routeRuleOf(c: Context): RouteRule | undefined {
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
  return ROUTE_PERMISSIONS[`${method} ${routePath(c)}`];
}

function checkRule(c: Context, rule: RouteRule, resource: Resource): void {
  const permissions = requiredFor(rule, resource, c.req.param('entityType')) ?? [];
  if (permissions.length === 0) throw new ForbiddenError();
  for (const permission of permissions) requireCan(c, permission, resource);
}

type CarsFromRequest = (c: Context) => string[] | 'mine' | Promise<string[] | ExpenseCars>;

export const MAX_CARS_BEFORE_SESSION = 50;

const carsBeforeSession = new WeakMap<ResourceOf, CarsFromRequest>();
const deferrableChecks = new WeakSet<MiddlewareHandler>();

export function deferrable<T extends ResourceOf>(resourceOf: T, carsOf: CarsFromRequest): T {
  carsBeforeSession.set(resourceOf, carsOf);
  return resourceOf;
}

export function isDeferrableCheck(handler: unknown): boolean {
  return deferrableChecks.has(handler as MiddlewareHandler);
}

async function checkDeferredSession(
  c: Context,
  resourceOf: ResourceOf
): Promise<Response | undefined> {
  if (!hasDeferredSession(c)) return undefined;
  const carsOf = carsBeforeSession.get(resourceOf);
  const wanted = carsOf ? await carsOf(c) : [];
  if (wanted === 'mine') return resolveDeferredSession(c, 'mine');
  const capped = (ids: readonly string[]) => {
    const unique = [...new Set(ids)];
    return unique.length <= MAX_CARS_BEFORE_SESSION ? unique : [];
  };
  if (isExpenseCars(wanted)) {
    return resolveDeferredSession(c, { expenseId: wanted.expenseId, plus: capped(wanted.plus) });
  }
  return resolveDeferredSession(c, capped(wanted));
}

export const ownAccountWithCars: ResourceOf = deferrable(
  (c) => ({ kind: 'account', userId: c.get('user').id }),
  () => 'mine'
);

export function authorize(resourceOf: ResourceOf): MiddlewareHandler {
  const authorized: MiddlewareHandler = async (c, next) => {
    const limited = await checkDeferredSession(c, resourceOf);
    if (limited) return limited;
    const rule = routeRuleOf(c);
    if (!rule || isPublicRule(rule)) throw new ForbiddenError();
    const found = await resourceOf(c);
    const resources = Array.isArray(found) ? found : [found];
    if (resources.length === 0) throw new ForbiddenError();
    await loadResolver(c, resources);
    for (const resource of resources) checkRule(c, rule, resource);
    await next();
  };
  if (carsBeforeSession.has(resourceOf)) deferrableChecks.add(authorized);
  return authorized;
}

const noCars = () => [];

export const ownAccount: ResourceOf = deferrable(
  (c) => ({ kind: 'account', userId: c.get('user').id }),
  noCars
);

export const serverResource: ResourceOf = deferrable(() => ({ kind: 'server' }), noCars);

export function vehicleOrOwnAccount(vehicleId: string | undefined, c: Context): Resource {
  return vehicleId ? { kind: 'vehicle', vehicleId } : { kind: 'account', userId: c.get('user').id };
}

export function queryVehicleOrOwnAccount(
  name = 'vehicleId',
  withoutVehicle: 'none' | 'mine' = 'none'
): ResourceOf {
  return deferrable(
    (c) => vehicleOrOwnAccount(c.req.query(name), c),
    (c) => {
      const id = c.req.query(name);
      if (id) return [id];
      return withoutVehicle === 'mine' ? 'mine' : [];
    }
  );
}

export async function bodyCarIds(c: Context, key: string): Promise<string[]> {
  let body: unknown;
  try {
    body = await readJsonBody(c);
  } catch {
    return [];
  }
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : null;
  const ids = Array.isArray(value) ? value : [value];
  return ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function vehicleParam(name: string): ResourceOf {
  return deferrable(
    (c) => ({ kind: 'vehicle', vehicleId: c.req.param(name) ?? '' }),
    (c) => [c.req.param(name) ?? '']
  );
}

export function vehicleEntry(
  vehicleId: string,
  ownerId: string,
  createdBy: string | null
): Resource {
  return { kind: 'vehicle', vehicleId, entryCreatedBy: createdBy ?? ownerId };
}

export interface EntryActions {
  canEdit: boolean;
  canDelete: boolean;
  canEditLocation: boolean;
}

export function authoredBy(
  entry: { userId: string; createdBy?: string | null },
  actorId: string
): boolean {
  return entry.userId === actorId || entry.createdBy === actorId;
}

export function vehicleEntryActions(
  c: Context,
  area: 'trip' | 'odometer',
  entry: { vehicleId: string; userId: string; createdBy: string | null }
): EntryActions {
  const resolver = requestResolver(c);
  const resource = vehicleEntry(entry.vehicleId, entry.userId, entry.createdBy);
  const canEdit = resolver.can(`vehicle.${area}.write`, resource).allow;
  return {
    canEdit,
    canDelete: resolver.can(`vehicle.${area}.delete`, resource).allow,
    canEditLocation: canEdit && authoredBy(entry, c.get('user').id),
  };
}

export function withActions<T extends object>(row: T, actions: EntryActions | null): T {
  return actions ? { ...row, ...actions } : row;
}
