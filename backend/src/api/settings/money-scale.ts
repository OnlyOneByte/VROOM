import type { Context } from 'hono';
import { repos } from '../../app-context';
import { preferencesAtCheck } from '../../middleware/auth';
import { carAtCheck } from '../../permissions/grants';
import { minorUnitScale } from '../../utils/money';
import { DEFAULT_CURRENCY } from './repository';

export function currencyAtCheck(c: Context, ownerId: string, vehicleId?: string): string | null {
  const car = vehicleId ? carAtCheck(c, vehicleId) : undefined;
  if (car && car.vehicle.userId === ownerId) return car.ownerCurrency ?? DEFAULT_CURRENCY;
  if (ownerId !== c.get('user')?.id) return null;
  const prefs = preferencesAtCheck(c);
  if (prefs === undefined) return null;
  return prefs?.currencyUnit ?? DEFAULT_CURRENCY;
}

export async function moneyScaleAtCheck(
  c: Context,
  ownerId: string,
  vehicleId?: string
): Promise<number> {
  const currency = currencyAtCheck(c, ownerId, vehicleId);
  return currency ? minorUnitScale(currency) : repos().preferences.moneyScale(ownerId);
}
