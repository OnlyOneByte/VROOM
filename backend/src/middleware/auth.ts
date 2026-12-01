import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { User } from 'lucia';
import type { AuthUser } from '../api/auth/lucia';
import { clearSessionCookie, validateAndRefreshSession } from '../api/auth/utils';
import { appContext } from '../app-context';
import { AccountPendingError, AuthenticationError } from '../errors';
import type { Actor } from '../permissions/resolve';
import { logger } from '../utils/logger';

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthUser;
    session: { id: string; expiresAt: Date };
  }
}

export const requireAuth: MiddlewareHandler = async (c, next) => {
  const sessionId = getCookie(c, appContext().lucia.sessionCookieName);

  if (!sessionId) {
    throw new AuthenticationError('Authentication required');
  }

  const result = await sessionFor(c, sessionId);
  if (!result) {
    clearSessionCookie(c, appContext().lucia.sessionCookieName);
    throw new AuthenticationError('Invalid or expired session');
  }

  c.set('session', result.session);
  c.set('user', result.user);
  if (result.actor) c.set('actor', result.actor);
  if (result.user.pendingApprovalAt && !PENDING_ALLOWED.has(`${c.req.method} ${c.req.path}`)) {
    throw new AccountPendingError();
  }
  return next();
};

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
  const result = await validateAndRefreshSession(sessionId, appContext().lucia, c);
  if (!result) return null;
  return {
    user: result.user,
    session: { id: result.session.id, expiresAt: result.session.expiresAt },
    actor: actorOf(result.user),
  };
}

function actorOf(user: User): Actor {
  return { userId: user.id, disabled: user.disabled, demo: user.demo };
}

const PENDING_ALLOWED = new Set([
  'GET /api/v1/auth/me',
  'POST /api/v1/auth/logout',
  'GET /api/v1/auth/capabilities',
]);

// Use validateAndRefreshSession: lucia.validateSession refreshes the sliding expiry only once per request.
export const optionalAuth: MiddlewareHandler = async (c, next) => {
  try {
    const sessionId = getCookie(c, appContext().lucia.sessionCookieName);

    if (sessionId) {
      const result = await validateAndRefreshSession(sessionId, appContext().lucia, c);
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
