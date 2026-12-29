import { and, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import { dbCapabilities } from '../../db/dialect/active';
import { rawAll } from '../../db/dialect/index';
import type { AppHandle } from '../../db/handle';
import { sessions } from '../../db/schema';
import { DemoReadOnlyError, NotFoundError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { recordAccountEvent } from './account-events';
import { DEMO_USER_ID } from './demo';
import { sessionHandleOf, storedSessionId } from './session-id';
import { SESSION_COOKIE_NAME } from './session-store';
import { clearSessionCookie } from './utils';

export interface SessionView {
  id: string;
  current: boolean;
  createdAt: number | null;
  lastSeenAt: number | null;
  device: string | null;
  network: string | null;
  signInMethod: string | null;
  installedApp: boolean;
}

function signedIn(c: Context): { userId: string; currentStored: string } {
  const user = c.get('user');
  const session = c.get('session');
  if (user.id === DEMO_USER_ID) throw new DemoReadOnlyError();
  return { userId: user.id, currentStored: storedSessionId(session.id) };
}

async function ownSessions(userId: string) {
  return appContext()
    .asyncDb.select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      device: sessions.device,
      network: sessions.network,
      signInMethod: sessions.signInMethod,
      installedApp: sessions.installedApp,
    })
    .from(sessions)
    .where(eq(sessions.userId, userId))
    .orderBy(desc(sessions.lastSeenAt), desc(sessions.createdAt));
}

export async function holdSignInMethods(tx: AppHandle, userId: string): Promise<void> {
  if (dbCapabilities().rowLocks) {
    await rawAll(tx, sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
  }
}

export async function endSessionsStartedBy(
  tx: AppHandle,
  userId: string,
  signInMethod: string,
  keepStored: string
): Promise<void> {
  await tx
    .delete(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        ne(sessions.id, keepStored),
        or(eq(sessions.signInMethod, signInMethod), isNull(sessions.signInMethod))
      )
    );
}

const sessionRoutes = new Hono();

sessionRoutes.get('/', requireAuth, authorize(ownAccount), async (c) => {
  const { userId, currentStored } = signedIn(c);
  const rows = await ownSessions(userId);
  const data: SessionView[] = rows.map(({ id, ...details }) => ({
    id: sessionHandleOf(id),
    current: id === currentStored,
    ...details,
  }));
  return c.json({ success: true, data });
});

sessionRoutes.delete('/', requireAuth, authorize(ownAccount), async (c) => {
  const { userId, currentStored } = signedIn(c);
  const ended = await appContext()
    .asyncDb.delete(sessions)
    .where(and(eq(sessions.userId, userId), ne(sessions.id, currentStored)))
    .returning({ id: sessions.id });
  if (ended.length > 0) {
    await recordAccountEvent(userId, 'other_sessions_ended', {
      count: ended.length,
      sessionId: currentStored,
    });
  }
  return c.json({ success: true, data: { ended: ended.length } });
});

sessionRoutes.delete('/:id', requireAuth, authorize(ownAccount), async (c) => {
  const { userId, currentStored } = signedIn(c);
  const handle = c.req.param('id');
  const target = (await ownSessions(userId)).find((row) => sessionHandleOf(row.id) === handle);
  if (!target) throw new NotFoundError('Session');
  const ended = await appContext()
    .asyncDb.delete(sessions)
    .where(and(eq(sessions.id, target.id), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
  if (ended.length > 0) {
    await recordAccountEvent(userId, 'session_ended', {
      sessionId: currentStored,
      device: target.device,
      network: target.network,
      signInMethod: target.signInMethod,
    });
  }
  if (target.id === currentStored) clearSessionCookie(c, SESSION_COOKIE_NAME);
  return c.body(null, 204);
});

export { sessionRoutes };
