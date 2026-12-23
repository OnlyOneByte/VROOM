import { Hono } from 'hono';
import { DemoReadOnlyError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { accountEventsOf } from './account-events';
import { DEMO_USER_ID } from './demo';
import { sessionHandleOf, storedSessionId } from './session-id';

export const accountEventRoutes = new Hono();

accountEventRoutes.get('/', requireAuth, authorize(ownAccount), async (c) => {
  const user = c.get('user');
  if (user.id === DEMO_USER_ID) throw new DemoReadOnlyError();
  const currentStored = storedSessionId(c.get('session').id);
  const data = (await accountEventsOf(user.id)).map(({ sessionId, ...event }) => ({
    ...event,
    session: sessionId
      ? { id: sessionHandleOf(sessionId), current: sessionId === currentStored }
      : null,
  }));
  return c.json({ success: true, data });
});
