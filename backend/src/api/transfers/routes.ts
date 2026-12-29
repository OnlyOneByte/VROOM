import { Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { ConflictError, isUniqueConstraintError, NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, deferrable, ownAccount, type ResourceOf } from '../../permissions/authorize';
import { carAtCheck } from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { commonSchemas, zValidator } from '../../utils/validation';
import { deleteStoredPhotoObjects } from '../photos/photo-service';
import { sendPushes } from '../shares/notifications';
import { activityTracker } from '../sync/activity-tracker';
import { acceptTransfer } from './accept';
import { handOverRules } from './hand-over-rules';
import { offerTransfer, transferChoicesSchema } from './offer';
import {
  cancelTransfer,
  declineTransfer,
  listTransfers,
  type NoticedTransfer,
  toTransferView,
} from './repository';

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const offerSchema = z.object({
  vehicleId: z.string().min(1, 'Vehicle ID is required'),
  toUserId: z.string().min(1, 'Choose who takes over the car'),
  ...transferChoicesSchema.shape,
});

type Offer = z.infer<typeof offerSchema>;

const fromOfferVehicle: ResourceOf = deferrable(
  (c) => ({
    kind: 'vehicle',
    vehicleId: (c.req.valid('json' as never) as Offer).vehicleId,
  }),
  (c) => [(c.req.valid('json' as never) as Offer).vehicleId]
);

routes.get('/', authorize(ownAccount), async (c) => {
  const overview = await listTransfers(appContext().asyncDb, c.get('user').id);
  return c.json({ success: true, data: { ...overview, rules: handOverRules() } });
});

routes.post('/', zValidator('json', offerSchema), authorize(fromOfferVehicle), async (c) => {
  const user = c.get('user');
  const { vehicleId, toUserId, ...choices } = c.req.valid('json');
  const vehicle = carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId));
  if (!vehicle) throw new NotFoundError('Vehicle');
  const { noticed, personName } = await offerTransfer(appContext().asyncDb, {
    vehicle,
    from: { id: user.id, displayName: user.displayName },
    toUserId,
    choices,
  });
  return c.json(
    {
      success: true,
      data: settled(noticed, user.id, personName),
      message: 'Offer sent',
    },
    201
  );
});

function settled(noticed: NoticedTransfer, userId: string, personName: string | null) {
  if (noticed.push) sendPushes([noticed.push]);
  return toTransferView(noticed.transfer, userId, personName);
}

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const cancelled = await cancelTransfer(
      appContext().asyncDb,
      c.req.valid('param').id,
      user.id,
      user.displayName
    );
    if (!cancelled) throw new NotFoundError('Transfer');
    return c.json({
      success: true,
      data: settled(cancelled, user.id, null),
      message: 'Offer withdrawn',
    });
  }
);

routes.post(
  '/:id/decline',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const declined = await declineTransfer(
      appContext().asyncDb,
      c.req.valid('param').id,
      user.id,
      user.displayName
    );
    if (!declined) throw new NotFoundError('Transfer');
    return c.json({
      success: true,
      data: settled(declined, user.id, null),
      message: 'Offer declined',
    });
  }
);

function mentionsPlate(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    const { message, constraint_name, cause } = current as {
      message?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (/license_plate/.test(`${message ?? ''} ${constraint_name ?? ''}`)) return true;
    current = cause;
  }
  return false;
}

routes.post(
  '/:id/accept',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const accepted = await acceptTransfer(
      appContext().asyncDb,
      c.req.valid('param').id,
      user.id,
      user.displayName
    ).catch((error: unknown) => {
      if (isUniqueConstraintError(error) && mentionsPlate(error)) {
        throw new ConflictError('You already have a car with this license plate');
      }
      throw error;
    });
    const formerOwner = accepted.transfer.fromUserId;
    if (formerOwner) {
      activityTracker.markDataChanged(formerOwner).catch(() => undefined);
      deleteStoredPhotoObjects(accepted.leftPhotos, formerOwner).catch((error: unknown) => {
        logger.error('Photo cleanup after hand-over failed', {
          transferId: accepted.transfer.id,
          error,
        });
      });
    }
    return c.json({
      success: true,
      data: settled(accepted, user.id, accepted.fromName),
      message: `You now own ${accepted.transfer.vehicleName}`,
    });
  }
);

export { routes };
