import { Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { TRANSFER_REMINDER_MODES } from '../../db/types';
import {
  ConflictError,
  isUniqueConstraintError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, deferrable, ownAccount, type ResourceOf } from '../../permissions/authorize';
import { carAtCheck } from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { commonSchemas, zValidator } from '../../utils/validation';
import { deleteStoredPhotoObjects } from '../photos/photo-service';
import { sendPushes } from '../shares/notifications';
import { inviteExpiry } from '../shares/repository';
import { activityTracker } from '../sync/activity-tracker';
import { acceptTransfer } from './accept';
import { handOverRules } from './hand-over-rules';
import {
  cancelTransfer,
  createTransfer,
  declineTransfer,
  expireTransfer,
  listTransfers,
  type NoticedTransfer,
  toTransferView,
  transferTarget,
  vehicleLabel,
} from './repository';

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const offerSchema = z.object({
  vehicleId: z.string().min(1, 'Vehicle ID is required'),
  toUserId: z.string().min(1, 'Choose who takes over the car'),
  oldOwnerStays: z.boolean().default(false),
  copyRoles: z.boolean().default(true),
  reminders: z.enum(TRANSFER_REMINDER_MODES).default('copy'),
  copyInsuranceCosts: z.boolean().default(false),
  copyPhotos: z.boolean().default(false),
});

type Offer = z.infer<typeof offerSchema>;

const fromOfferVehicle: ResourceOf = deferrable(
  (c) => ({
    kind: 'vehicle',
    vehicleId: (c.req.valid('json' as never) as Offer).vehicleId,
  }),
  (c) => [(c.req.valid('json' as never) as Offer).vehicleId]
);

const NOT_A_MEMBER = 'Choose someone who already has access to this car';

routes.get('/', authorize(ownAccount), async (c) => {
  const overview = await listTransfers(appContext().asyncDb, c.get('user').id);
  return c.json({ success: true, data: { ...overview, rules: handOverRules() } });
});

routes.post('/', zValidator('json', offerSchema), authorize(fromOfferVehicle), async (c) => {
  const user = c.get('user');
  const { vehicleId, toUserId, ...choices } = c.req.valid('json');
  const vehicle = carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId));
  if (!vehicle) throw new NotFoundError('Vehicle');
  if (toUserId === user.id) throw new ValidationError(NOT_A_MEMBER);

  const db = appContext().asyncDb;
  const target = await transferTarget(db, vehicle, toUserId);
  if (!target?.member) throw new ValidationError(NOT_A_MEMBER);
  if (target.blocked) throw new ValidationError(`${target.name} can't take over a car right now`);
  if (target.currency !== target.ownerCurrency) {
    throw new ValidationError(
      `${target.name} uses ${target.currency} and you use ${target.ownerCurrency}. One of you needs to change currency first.`
    );
  }
  if (target.plateTaken) {
    throw new ConflictError(`${target.name} already has a car with this license plate`);
  }
  const alreadyOffered = new ConflictError(
    'This car already has an open ownership offer. Cancel it first.'
  );
  if (target.pendingId && !target.pendingClosed) throw alreadyOffered;
  if (target.pendingId) await expireTransfer(db, target.pendingId);

  const offered = await createTransfer(
    db,
    {
      ...choices,
      vehicleId,
      vehicleName: vehicleLabel(vehicle),
      fromUserId: user.id,
      toUserId,
      expiresAt: inviteExpiry(),
    },
    user.displayName
  ).catch((error: unknown) => {
    if (isUniqueConstraintError(error)) throw alreadyOffered;
    throw error;
  });
  if (!offered) throw alreadyOffered;
  return c.json(
    {
      success: true,
      data: settled(offered, user.id, target.name),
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
