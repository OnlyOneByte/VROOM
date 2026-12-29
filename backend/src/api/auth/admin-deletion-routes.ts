import { Hono } from 'hono';
import { z } from 'zod';
import { markNothingChanged, requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { requestResolver } from '../../permissions/grants';
import { commonSchemas, zValidator } from '../../utils/validation';
import { adminDeletionPreview, scheduleDeletionByAdmin } from './admin-deletion';
import { storedSessionId } from './session-id';

const confirmSchema = z
  .object({ confirm: z.string().trim().min(1, "Type the account's email to confirm") })
  .strict();

export const adminDeletionRoutes = new Hono();
adminDeletionRoutes.use('*', requireAuth);

adminDeletionRoutes.get(
  '/:id/deletion',
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const { id } = c.req.valid('param');
    const preview = await adminDeletionPreview(requestResolver(c), c.get('user').id, id);
    return c.json({ success: true, data: preview });
  }
);

adminDeletionRoutes.post(
  '/:id/deletion',
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  zValidator('json', confirmSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    markNothingChanged(c);
    const actor = { id: c.get('user').id, sessionId: storedSessionId(c.get('session').id) };
    const scheduled = await scheduleDeletionByAdmin(actor, id, c.req.valid('json').confirm);
    return c.json({ success: true, data: { id, ...scheduled } });
  }
);
