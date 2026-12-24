import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { DemoReadOnlyError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import {
  cancelDeletion,
  type DeletionAccount,
  deletionPreview,
  scheduleDeletion,
} from './deletion';
import { DEMO_USER_ID } from './demo';
import { storedSessionId } from './session-id';
import { clearSessionCookie } from './utils';

export const DELETION_CONFIRMATION = 'DELETE';

const confirmSchema = z
  .object({
    confirm: z.literal(DELETION_CONFIRMATION, `Type ${DELETION_CONFIRMATION} to confirm`),
  })
  .strict();

function ownUser(c: Context) {
  const user = c.get('user');
  if (user.id === DEMO_USER_ID) throw new DemoReadOnlyError();
  return user;
}

function accountOf(c: Context): DeletionAccount {
  return { id: ownUser(c).id, sessionId: storedSessionId(c.get('session').id) };
}

export const deletionRoutes = new Hono();

deletionRoutes.get('/', requireAuth, authorize(ownAccount), async (c) => {
  const user = ownUser(c);
  return c.json({ success: true, data: await deletionPreview(user.id) });
});

deletionRoutes.post(
  '/',
  requireAuth,
  authorize(ownAccount),
  zValidator('json', confirmSchema),
  async (c) => {
    const scheduled = await scheduleDeletion(accountOf(c));
    clearSessionCookie(c, appContext().lucia.sessionCookieName);
    return c.json({ success: true, data: scheduled });
  }
);

deletionRoutes.post('/cancel', requireAuth, authorize(ownAccount), async (c) => {
  const cancelled = await cancelDeletion(accountOf(c));
  return c.json({ success: true, data: { cancelled } });
});
