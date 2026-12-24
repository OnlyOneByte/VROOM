import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { DemoReadOnlyError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount, serverResource } from '../../permissions/authorize';
import { ROLE_MANAGE_PERMISSION, requestResolver } from '../../permissions/grants';
import { FULL_ADMIN_PERMISSIONS } from '../../permissions/server-admins';
import { commonSchemas, zValidator } from '../../utils/validation';
import { adminTarget, type DeletionTarget, deletionPreview, scheduleDeletion } from './deletion';
import { DEMO_USER_ID } from './demo';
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

function actorOf(c: Context): DeletionTarget {
  const resolver = requestResolver(c);
  const can = (permission: string) => resolver.can(permission, { kind: 'server' }).allow;
  return {
    id: ownUser(c).id,
    managesRoles: can(ROLE_MANAGE_PERMISSION),
    fullAdmin: FULL_ADMIN_PERMISSIONS.every(can),
  };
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
    const actor = actorOf(c);
    const scheduled = await scheduleDeletion(actor, actor);
    clearSessionCookie(c, appContext().lucia.sessionCookieName);
    return c.json({ success: true, data: scheduled });
  }
);

deletionRoutes.get(
  '/accounts/:id',
  requireAuth,
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const target = await adminTarget(actorOf(c), c.req.valid('param').id);
    return c.json({ success: true, data: await deletionPreview(target.id) });
  }
);

deletionRoutes.post(
  '/accounts/:id',
  requireAuth,
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  zValidator('json', confirmSchema),
  async (c) => {
    const actor = actorOf(c);
    const target = await adminTarget(actor, c.req.valid('param').id);
    return c.json({ success: true, data: await scheduleDeletion(actor, target) });
  }
);
