import { appContext } from '../../app-context';
import { ValidationError } from '../../errors';
import type { Resolver } from '../../permissions/resolve';
import { carsToResolve, linkedCarRefs, type SharedCarToResolve } from './admin-deletion-cars';
import { heldTargetFor, refuseSelf, targetFor } from './admin-deletion-target';
import {
  type DeletionPreview,
  deletionPreview,
  type ScheduledDeletion,
  SharedVehiclesError,
  scheduleDeletion,
} from './deletion';

export interface AdminActor {
  id: string;
  sessionId: string;
}

export interface AdminDeletionPreview extends Omit<DeletionPreview, 'sharedVehicles'> {
  sharedCars: SharedCarToResolve[];
}

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function adminDeletionPreview(
  actor: Resolver,
  actorId: string,
  targetId: string
): Promise<AdminDeletionPreview> {
  await targetFor(appContext().asyncDb, actor, actorId, targetId);
  const { sharedVehicles: _, ...counts } = await deletionPreview(targetId);
  const linked = await carsToResolve(targetId, actorId);
  return { ...counts, sharedVehicleCount: linked.total, sharedCars: linked.cars };
}

export function scheduleDeletionByAdmin(
  actor: AdminActor,
  targetId: string,
  confirm: string
): Promise<ScheduledDeletion> {
  refuseSelf(actor.id, targetId);
  return scheduleDeletion(
    { id: targetId, sessionId: actor.sessionId, actorId: actor.id },
    new Date(),
    async (tx) => {
      const target = await heldTargetFor(tx, actor.id, targetId);
      if (!sameEmail(target.email, confirm)) {
        throw new ValidationError(`Type ${target.email} to confirm which account to delete`);
      }
      const linked = await linkedCarRefs(tx, target.id);
      if (linked.length > 0) throw new SharedVehiclesError(linked);
    }
  );
}
