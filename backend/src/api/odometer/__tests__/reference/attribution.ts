import type { Context } from 'hono';
import { appContext, repos } from '../../../../app-context';
import { ForbiddenError, ValidationError } from '../../../../errors';
import { carAtCheck, loadResolver, requestResolver } from '../../../../permissions/grants';
import { findDriver, ownDriverId } from '../../../drivers/repository';

function mayRecordOthers(c: Context, vehicleId: string): boolean {
  return requestResolver(c).can('vehicle.driver.record', {
    kind: 'vehicle',
    vehicleId,
  }).allow;
}

async function assertActiveDriver(vehicleId: string, driverId: string): Promise<void> {
  const driver = await findDriver(appContext().asyncDb, vehicleId, driverId);
  if (!driver || driver.archivedAt !== null) {
    throw new ValidationError("That driver doesn't drive this vehicle");
  }
}

async function assertMayAttribute(
  c: Context,
  vehicleId: string,
  requested: string | null,
  current: string | null | undefined
): Promise<void> {
  await loadResolver(c, [{ kind: 'vehicle', vehicleId }]);
  if (mayRecordOthers(c, vehicleId)) return;
  const own = await ownDriverId(appContext().asyncDb, vehicleId, c.get('user').id);
  if (current && current !== own) {
    throw new ForbiddenError("Only people who record drivers can change someone else's entry");
  }
  if (requested !== null && requested !== own) {
    throw new ForbiddenError('You can only record yourself as the driver');
  }
}

export async function attributedDriver(
  c: Context,
  vehicleId: string,
  requested: string | null | undefined,
  current?: string | null
): Promise<string | null | undefined> {
  const vehicle = carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId));
  const userId = c.get('user').id;
  const creating = current === undefined;
  if (!vehicle?.carShareEnabled) {
    if (requested) throw new ValidationError('Car sharing is off for this vehicle');
    return creating ? null : undefined;
  }
  if (requested === undefined) {
    if (!creating) return undefined;
    const car = carAtCheck(c, vehicleId);
    return car ? car.ownDriverId : ownDriverId(appContext().asyncDb, vehicleId, userId);
  }
  if (requested !== null) await assertActiveDriver(vehicleId, requested);
  await assertMayAttribute(c, vehicleId, requested, current);
  return requested;
}
