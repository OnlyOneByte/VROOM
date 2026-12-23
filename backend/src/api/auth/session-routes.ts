import type { Context } from 'hono';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import { DemoReadOnlyError, NotFoundError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { recordAccountEvent } from './account-events';
import { DEMO_USER_ID } from './demo';
import { sessionHandleOf, storedSessionId } from './session-id';
import { endOtherSessions, endSession, ownSessions } from './session-repository';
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

const sessionRoutes = new Hono();

sessionRoutes.get('/', requireAuth, authorize(ownAccount), async (c) => {
  const { userId, currentStored } = signedIn(c);
  const rows = await ownSessions(appContext().asyncDb, userId);
  const data: SessionView[] = rows.map(({ id, ...details }) => ({
    id: sessionHandleOf(id),
    current: id === currentStored,
    ...details,
  }));
  return c.json({ success: true, data });
});

sessionRoutes.delete('/', requireAuth, authorize(ownAccount), async (c) => {
  const { userId, currentStored } = signedIn(c);
  const ended = await endOtherSessions(appContext().asyncDb, userId, currentStored);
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
  const target = (await ownSessions(appContext().asyncDb, userId)).find(
    (row) => sessionHandleOf(row.id) === handle
  );
  if (!target) throw new NotFoundError('Session');
  const ended = await endSession(appContext().asyncDb, userId, target.id);
  if (ended.length > 0) {
    await recordAccountEvent(userId, 'session_ended', {
      sessionId: currentStored,
      device: target.device,
      network: target.network,
      signInMethod: target.signInMethod,
    });
  }
  if (target.id === currentStored) clearSessionCookie(c, appContext().lucia.sessionCookieName);
  return c.body(null, 204);
});

export { sessionRoutes };
