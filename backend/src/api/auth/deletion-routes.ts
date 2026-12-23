import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { DemoReadOnlyError, ValidationError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import {
  ROLE_MANAGE_PERMISSION,
  requestResolver,
  roleManagerCount,
} from '../../permissions/grants';
import { zValidator } from '../../utils/validation';
import { deletionPreview, requestDeletion } from './deletion';
import { DEMO_USER_ID } from './demo';
import { clearSessionCookie } from './utils';

const confirmSchema = z.object({ confirmEmail: z.string().trim().min(1).max(320) }).strict();

function ownUser(c: Context) {
  const user = c.get('user');
  if (user.id === DEMO_USER_ID) throw new DemoReadOnlyError();
  return user;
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
    const user = ownUser(c);
    if (c.req.valid('json').confirmEmail.toLowerCase() !== user.email.toLowerCase()) {
      throw new ValidationError('Type your account email to confirm');
    }
    const managesRoles = requestResolver(c).can(ROLE_MANAGE_PERMISSION, { kind: 'server' }).allow;
    const scheduled = await requestDeletion(
      user.id,
      async () => managesRoles && (await roleManagerCount(appContext().asyncDb, user.id)) === 0
    );
    clearSessionCookie(c, appContext().lucia.sessionCookieName);
    return c.json({ success: true, data: scheduled });
  }
);
