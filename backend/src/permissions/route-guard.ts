import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { DEMO_USER_ID } from '../api/auth/demo-account';
import { DemoReadOnlyError, ForbiddenError } from '../errors';
import { withImplied } from './resolve';
import { DEMO_ROLE_KEY, ROLE_TEMPLATES } from './roles';
import { isPublicRule, ROUTE_PERMISSIONS, rulePermissions } from './route-map';

const DEMO_PERMISSIONS: ReadonlySet<string> = new Set(
  (ROLE_TEMPLATES.find((template) => template.key === DEMO_ROLE_KEY)?.permissions ?? []).flatMap(
    (permission) => [...withImplied(permission)]
  )
);

export const DEFERRED_SESSION_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/v1/expenses',
  'GET /api/v1/vehicles/:id',
]);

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
  if (!rule || c.get('user')?.id !== DEMO_USER_ID) return;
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
  if (!DEFERRED_SESSION_ROUTES.has(key)) assertDemoMayUse(c);
  return next();
};
