import { Hono } from 'hono';
import { z } from 'zod';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, serverResource } from '../../permissions/authorize';
import { commonSchemas, zValidator } from '../../utils/validation';
import {
  adminDeletionPreview,
  deleteSharedCar,
  handOverSharedCar,
  scheduleDeletionByAdmin,
} from './admin-deletion';
import { storedSessionId } from './session-id';

const confirmSchema = z
  .object({ confirm: z.string().trim().min(1, "Type the account's email to confirm") })
  .strict();

const handOverSchema = z.object({ toUserId: z.string().min(1, 'Choose who takes over the car') });

const carParams = z.object({
  id: commonSchemas.idParam.shape.id,
  vehicleId: commonSchemas.idParam.shape.id,
});

export const adminDeletionRoutes = new Hono();
adminDeletionRoutes.use('*', requireAuth);
adminDeletionRoutes.use('*', changeTracker);

adminDeletionRoutes.get(
  '/:id/deletion',
  authorize(serverResource),
  zValidator('param', commonSchemas.idParam),
  async (c) => {
    const { id } = c.req.valid('param');
    return c.json({ success: true, data: await adminDeletionPreview(c.get('user').id, id) });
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
  '/:id/deletion/cars/:vehicleId/hand-over',
  authorize(serverResource),
  zValidator('param', carParams),
  zValidator('json', handOverSchema),
  async (c) => {
    const { id, vehicleId } = c.req.valid('param');
    await handOverSharedCar(c.get('user').id, id, vehicleId, c.req.valid('json').toUserId);
    return c.json({ success: true, message: 'Offer sent' });
  }
);

adminDeletionRoutes.delete(
  '/:id/deletion/cars/:vehicleId',
  authorize(serverResource),
  zValidator('param', carParams),
  async (c) => {
    const { id, vehicleId } = c.req.valid('param');
    await deleteSharedCar(c.get('user').id, id, vehicleId);
    return c.json({ success: true, message: 'Car deleted' });
  }
);
