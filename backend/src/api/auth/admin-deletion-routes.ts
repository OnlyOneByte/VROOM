import { Hono } from 'hono';
import { z } from 'zod';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { requestResolver } from '../../permissions/grants';
import { commonSchemas, zValidator } from '../../utils/validation';
import { adminDeletionPreview, scheduleDeletionByAdmin } from './admin-deletion';
import { deleteSharedCar, handOverSharedCar } from './admin-deletion-cars';
import { storedSessionId } from './session-id';

const confirmSchema = z
  .object({ confirm: z.string().trim().min(1, "Type the account's email to confirm") })
  .strict();

const carSchema = z.object({ vehicleId: z.string().min(1, 'Choose a car') });

const handOverSchema = carSchema
  .extend({ toUserId: z.string().min(1, 'Choose who takes over the car') })
  .strict();

export const adminDeletionRoutes = new Hono();
adminDeletionRoutes.use('*', requireAuth);
adminDeletionRoutes.use('*', changeTracker);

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
    const actor = { id: c.get('user').id, sessionId: storedSessionId(c.get('session').id) };
    const scheduled = await scheduleDeletionByAdmin(actor, id, c.req.valid('json').confirm);
    return c.json({ success: true, data: { id, ...scheduled } });
  }
);

adminDeletionRoutes.post(
  '/:id/deletion/hand-over',
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  zValidator('json', handOverSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const { vehicleId, toUserId } = c.req.valid('json');
    await handOverSharedCar(c.get('user').id, id, vehicleId, toUserId);
    return c.json({ success: true, message: 'Offer sent' });
  }
);

adminDeletionRoutes.delete(
  '/:id/deletion/car',
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  zValidator('query', carSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    await deleteSharedCar(c.get('user').id, id, c.req.valid('query').vehicleId);
    return c.json({ success: true, message: 'Car deleted' });
  }
);
