import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { DemoReadOnlyError, ForbiddenError } from '../errors';
import { isDemoActor, withImplied } from './resolve';
import { DEMO_ROLE_KEY, ROLE_TEMPLATES } from './roles';
import { isPublicRule, ROUTE_PERMISSIONS, rulePermissions } from './route-map';

const DEMO_PERMISSIONS: ReadonlySet<string> = new Set(
  (ROLE_TEMPLATES.find((template) => template.key === DEMO_ROLE_KEY)?.permissions ?? []).flatMap(
    (permission) => [...withImplied(permission)]
  )
);

const deferredRoutes = new Set<string>();
export const DEFERRED_SESSION_ROUTES: ReadonlySet<string> = deferredRoutes;

const safeBeforeSession = new WeakSet<object>();
const sessionGates = new WeakSet<object>();

export function markSafeBeforeSession<T extends object>(handler: T): T {
  safeBeforeSession.add(handler);
  return handler;
}

export function markSessionGate<T extends object>(handler: T): T {
  sessionGates.add(handler);
  return markSafeBeforeSession(handler);
}

interface RegisteredRoute {
  method: string;
  path: string;
  handler: unknown;
}

const GLOBAL_PATHS = new Set(['*', '/*', '/api/*']);

function covers(pattern: string, path: string): boolean {
  const want = pattern.split('/');
  const have = path.split('/');
  for (let i = 0; i < want.length; i++) {
    if (want[i] === '*') return have.length >= i;
    if (have[i] === undefined) return false;
    if (want[i] !== have[i] && !want[i]?.startsWith(':') && !have[i]?.startsWith(':')) return false;
  }
  return want.length === have.length;
}

function safelyDeferred(routes: readonly RegisteredRoute[], check: RegisteredRoute): boolean {
  const own = routes.filter((r) => r.method === check.method && r.path === check.path);
  const before = own.slice(0, own.indexOf(check));
  if (!before.every((r) => safeBeforeSession.has(r.handler as object))) return false;
  const enclosing = routes.filter(
    (r) => r.method === 'ALL' && !GLOBAL_PATHS.has(r.path) && covers(r.path, check.path)
  );
  return (
    enclosing.some((r) => sessionGates.has(r.handler as object)) &&
    enclosing.every((r) => safeBeforeSession.has(r.handler as object))
  );
}

export function registerDeferredSessionRoutes(
  routes: readonly RegisteredRoute[],
  isDeferrableCheck: (handler: unknown) => boolean
): void {
  deferredRoutes.clear();
  for (const route of routes) {
    if (route.method === 'ALL' || !isDeferrableCheck(route.handler)) continue;
    if (safelyDeferred(routes, route)) deferredRoutes.add(`${route.method} ${route.path}`);
  }
}

function matchedRouteKey(c: Context): string | null {
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method;
  const route = matchedRoutes(c).find((candidate) => candidate.method === method);
  return route ? `${method} ${route.path}` : null;
}

export function defersSession(c: Context): boolean {
  const key = matchedRouteKey(c);
  return key !== null && DEFERRED_SESSION_ROUTES.has(key);
}

export function assertDemoMayUse(c: Context): void {
  const key = matchedRouteKey(c);
  const rule = key ? ROUTE_PERMISSIONS[key] : undefined;
  const user = c.get('user');
  const actor = c.get('actor') ?? (user ? { userId: user.id, disabled: false } : undefined);
  if (!rule || !actor || !isDemoActor(actor)) return;
  if (isPublicRule(rule)) {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') throw new DemoReadOnlyError();
    return;
  }
  if (!rulePermissions(rule).every((permission) => DEMO_PERMISSIONS.has(permission))) {
    throw new DemoReadOnlyError();
  }
}

export const routeGuard: MiddlewareHandler = async (c, next) => {
  const key = matchedRouteKey(c);
  if (!key) return next();
  if (!ROUTE_PERMISSIONS[key]) throw new ForbiddenError();
  if (c.get('user') || !DEFERRED_SESSION_ROUTES.has(key)) assertDemoMayUse(c);
  return next();
};
