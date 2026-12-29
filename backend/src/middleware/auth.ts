import type { Context, MiddlewareHandler, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import type { SecureHeadersVariables } from 'hono/secure-headers';
import { sessionWithGrants } from '../api/auth/session-prefetch';
import { SESSION_COOKIE_NAME, withPrefetchedSession } from '../api/auth/session-store';
import type { AuthUser, SessionUser } from '../api/auth/session-types';
import { clearSessionCookie, validateAndRefreshSession } from '../api/auth/utils';
import { appContext } from '../app-context';
import type { Expense, UserPreferences } from '../db/schema';
import { AccountPendingError, AuthenticationError, QueuedForOtherAccountError } from '../errors';
import { isExpenseCars, primeRequestResolver, type SnapshotCars } from '../permissions/grants';
import type { Actor, LoadingResolver } from '../permissions/resolve';
import { assertDemoMayUse, defersSession, markSessionGate } from '../permissions/route-guard';
import { logger } from '../utils/logger';
import { globalRateLimiter } from './rate-limit';

declare module 'hono' {
  interface ContextVariableMap extends SecureHeadersVariables {
    user: AuthUser;
    session: { id: string; expiresAt: Date };
    resolver: LoadingResolver;
    actor: Actor;
  }
}

export const QUEUED_FOR_HEADER = 'X-Queued-For';

function assertQueuedFor(c: Context, userId: string): void {
  const queuedFor = c.req.header(QUEUED_FOR_HEADER);
  if (queuedFor !== undefined && queuedFor !== userId) throw new QueuedForOtherAccountError();
}

const deferredSessions = new WeakMap<Context, string>();
const preferencesAtSessionCheck = new WeakMap<
  Context,
  {
    userId: string;
    preferences: UserPreferences | null;
    expense?: { id: string; row: Expense | null };
  }
>();

function loadedAtCheck(c: Context) {
  const loaded = preferencesAtSessionCheck.get(c);
  return loaded && loaded.userId === c.get('user')?.id ? loaded : undefined;
}

export function preferencesAtCheck(c: Context): UserPreferences | null | undefined {
  const loaded = loadedAtCheck(c);
  if (!loaded) return undefined;
  if (loaded.preferences && loaded.preferences.userId !== loaded.userId) return undefined;
  return loaded.preferences;
}

export function expenseAtCheck(c: Context, id: string): Expense | null | undefined {
  const loaded = loadedAtCheck(c)?.expense;
  if (!loaded || loaded.id !== id) return undefined;
  if (loaded.row === null) return null;
  return loaded.row.id === id ? loaded.row : undefined;
}

export const requireAuth: MiddlewareHandler = markSessionGate(async (c: Context, next: Next) => {
  const sessionId = getCookie(c, SESSION_COOKIE_NAME);

  if (!sessionId) {
    throw new AuthenticationError('Authentication required');
  }

  if (defersSession(c) && !c.get('user')) {
    deferredSessions.set(c, sessionId);
    await next();
    if (deferredSessions.has(c)) {
      const limited = await resolveDeferredSession(c, null);
      if (limited) c.res = limited;
    }
    return;
  }

  const result = await sessionFor(c, sessionId);
  if (!result) {
    clearSessionCookie(c, SESSION_COOKIE_NAME);
    throw new AuthenticationError('Invalid or expired session');
  }

  c.set('session', result.session);
  c.set('user', result.user);
  if (result.actor) c.set('actor', result.actor);
  assertQueuedFor(c, result.user.id);
  assertDemoMayUse(c);
  if (result.user.pendingApprovalAt && !PENDING_ALLOWED.has(`${c.req.method} ${c.req.path}`)) {
    throw new AccountPendingError();
  }
  return next();
});

export function hasDeferredSession(c: Context): boolean {
  return deferredSessions.has(c);
}

export async function resolveDeferredSession(
  c: Context,
  vehicleIds: SnapshotCars | null
): Promise<Response | undefined> {
  const sessionId = deferredSessions.get(c);
  if (!sessionId) return undefined;
  deferredSessions.delete(c);
  const db = appContext().asyncDb;
  const prefetched = vehicleIds ? await sessionWithGrants(db, sessionId, vehicleIds) : null;
  const result = prefetched
    ? await withPrefetchedSession(prefetched, () => sessionFor(c, sessionId))
    : await sessionFor(c, sessionId);
  if (!result) {
    clearSessionCookie(c, SESSION_COOKIE_NAME);
    throw new AuthenticationError('Invalid or expired session');
  }
  c.set('session', result.session);
  c.set('user', result.user);
  if (result.actor) c.set('actor', result.actor);
  assertQueuedFor(c, result.user.id);
  assertDemoMayUse(c);
  const limited = await globalRateLimiter(c, async () => {});
  if (limited) return limited;
  if (result.user.pendingApprovalAt && !PENDING_ALLOWED.has(`${c.req.method} ${c.req.path}`)) {
    throw new AccountPendingError();
  }
  if (prefetched && vehicleIds && result.actor) {
    primeRequestResolver(c, result.actor, prefetched.grantRows, vehicleIds);
    preferencesAtSessionCheck.set(c, {
      userId: result.user.id,
      preferences: prefetched.preferences,
      ...(isExpenseCars(vehicleIds) && {
        expense: { id: vehicleIds.expenseId, row: prefetched.expense },
      }),
    });
  }
  return undefined;
}

export async function sessionFor(
  c: Context,
  sessionId: string
): Promise<{
  user: AuthUser;
  session: { id: string; expiresAt: Date };
  actor?: Actor;
} | null> {
  const session = c.get('session');
  const user = c.get('user');
  if (session?.id === sessionId && user) return { user, session };
  const result = await validateAndRefreshSession(sessionId, appContext().sessions, c);
  if (!result) return null;
  return {
    user: result.user,
    session: { id: result.session.id, expiresAt: result.session.expiresAt },
    actor: actorOf(result.user),
  };
}

function actorOf(user: SessionUser): Actor {
  return { userId: user.id, disabled: user.disabled, demo: user.demo };
}

const PENDING_ALLOWED = new Set([
  'GET /api/v1/auth/me',
  'POST /api/v1/auth/logout',
  'GET /api/v1/auth/capabilities',
]);

// Use validateAndRefreshSession: sessions.validate refreshes the sliding expiry only once per request.
export const optionalAuth: MiddlewareHandler = async (c, next) => {
  if (defersSession(c)) return next();
  try {
    const sessionId = getCookie(c, SESSION_COOKIE_NAME);

    if (sessionId) {
      const result = await validateAndRefreshSession(sessionId, appContext().sessions, c);
      if (result) {
        c.set('user', result.user);
        c.set('session', { id: result.session.id, expiresAt: result.session.expiresAt });
        c.set('actor', actorOf(result.user));
      }
    }
  } catch (error) {
    logger.error('Optional auth error', { error });
  }
  return next();
};
