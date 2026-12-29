import { z } from 'zod';
import type { AppHandle } from '../../db/handle';
import type { Vehicle } from '../../db/schema';
import { TRANSFER_REMINDER_MODES } from '../../db/types';
import { ConflictError, isUniqueConstraintError, ValidationError } from '../../errors';
import { inviteExpiry } from '../shares/repository';
import {
  createTransfer,
  expireTransfer,
  type NoticedTransfer,
  type TransferChoices,
  transferTarget,
  vehicleLabel,
} from './repository';

export const transferChoicesSchema = z.object({
  oldOwnerStays: z.boolean().default(false),
  copyRoles: z.boolean().default(true),
  reminders: z.enum(TRANSFER_REMINDER_MODES).default('copy'),
  copyInsuranceCosts: z.boolean().default(false),
  copyPhotos: z.boolean().default(false),
});

export const NOT_A_MEMBER = 'Choose someone who already has access to this car';

export interface TransferOffer {
  vehicle: Vehicle;
  from: { id: string; displayName: string };
  toUserId: string;
  choices: TransferChoices;
}

export async function offerTransfer(
  db: AppHandle,
  { vehicle, from, toUserId, choices }: TransferOffer
): Promise<{ noticed: NoticedTransfer; personName: string }> {
  if (toUserId === from.id) throw new ValidationError(NOT_A_MEMBER);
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
      vehicleId: vehicle.id,
      vehicleName: vehicleLabel(vehicle),
      fromUserId: from.id,
      toUserId,
      expiresAt: inviteExpiry(),
    },
    from.displayName
  ).catch((error: unknown) => {
    if (isUniqueConstraintError(error)) throw alreadyOffered;
    throw error;
  });
  if (!offered) throw alreadyOffered;
  return { noticed: offered, personName: target.name };
}
