import type { Context } from 'hono';
import { repos } from '../../app-context';
import type { Expense, NewExpense, Vehicle } from '../../db/schema';
import { ValidationError } from '../../errors';
import { expenseAtCheck } from '../../middleware';
import { byCreatedThenInserted, loadResolver, readableCarsAtCheck } from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import SHARED_CURRENCIES from '../../shared-currencies.json';
import {
  expenseSummaryToApi,
  minorUnitScale,
  parsedToMinor,
  splitConfigFromApi,
} from '../../utils/money';
import { type VehicleAccess, vehicleAccess, writesFinancials } from '../../utils/vehicle-access';
import { assertMayClearDriver, attributedDriver } from '../drivers/attribution';
import { currencyAtCheck } from '../settings/money-scale';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { vehicleNameKey } from './import-csv';
import type { TargetUnitsResolver } from './import-mapping';
import type { SeenExpense } from './move-guards';
import type { ExpenseSummary } from './repository';
import { type OdometerCheck, type SplitConfig, splitConfigVehicleIds } from './validation';

interface OdometerReadingInput {
  vehicleId: string;
  mileage?: number | null;
  date: Date;
  timeZone?: string;
}

export async function odometerCheck(
  { vehicleId, mileage, date, timeZone }: OdometerReadingInput,
  excludeId?: string,
  known?: Vehicle | null
): Promise<OdometerCheck | null> {
  if (mileage == null) return null;
  const vehicle = known === undefined ? await repos().vehicles.findById(vehicleId) : known;
  return {
    vehicleId,
    mileage,
    date,
    timeZone: timeZone ?? 'UTC',
    excludeId,
    initialMileage: vehicle?.initialMileage,
  };
}

export async function editedOdometerCheck(
  existing: Expense,
  next: OdometerReadingInput
): Promise<OdometerCheck | null> {
  const unchanged =
    next.vehicleId === existing.vehicleId &&
    next.date.getTime() === existing.date.getTime() &&
    next.mileage === existing.mileage;
  if (unchanged) return null;
  return odometerCheck(next, existing.id);
}

export async function requireSplitWriteAccess(
  c: Context,
  splitConfig: SplitConfig
): Promise<{ ownerId: string; createdBy: string | null; writesFinancials: boolean }> {
  const actingUserId = c.get('user').id;
  const vehicleIds = [...new Set(splitConfigVehicleIds(splitConfig))];
  await loadResolver(
    c,
    vehicleIds.map((vehicleId) => vehicleResource(vehicleId))
  );
  const accesses: VehicleAccess[] = [];
  for (const vehicleId of vehicleIds) accesses.push(await vehicleAccess(c, vehicleId));
  const [ownerId, ...otherOwners] = [...new Set(accesses.map((access) => access.ownerId))];
  if (ownerId === undefined) throw new ValidationError('Split has no vehicles');
  if (otherOwners.length > 0) {
    throw new ValidationError('A split cannot span vehicles owned by different users');
  }
  return {
    ownerId,
    createdBy: ownerId === actingUserId ? null : actingUserId,
    writesFinancials: accesses.every(writesFinancials),
  };
}

export function vehicleResource(vehicleId: string, entryCreatedBy?: string | null): Resource {
  return { kind: 'vehicle', vehicleId, entryCreatedBy };
}

export async function storedExpense(c: Context, id: string): Promise<Expense | null> {
  const loaded = expenseAtCheck(c, id);
  return loaded !== undefined ? loaded : repos().expenses.findById(id);
}

export function splitFromApi<T extends { splitConfig: SplitConfig; totalAmount?: number }>(
  data: T,
  scale: number
): T {
  return {
    ...data,
    splitConfig: splitConfigFromApi(data.splitConfig, scale),
    ...(data.totalAmount !== undefined && { totalAmount: parsedToMinor(data.totalAmount, scale) }),
  };
}

export async function importAccount(
  c: Context,
  userId: string
): Promise<{ ownCars: Vehicle[]; accountCurrency: string }> {
  const loaded = readableCarsAtCheck(c)?.filter((car) => car.vehicle.userId === userId);
  const ownCars = loaded
    ? loaded.sort(byCreatedThenInserted).map((car) => car.vehicle)
    : await repos().vehicles.findByUserId(userId);
  const accountCurrency =
    currencyAtCheck(c, userId, ownCars[0]?.id) ??
    (await repos().preferences.getOrCreate(userId)).currencyUnit;
  return { ownCars, accountCurrency };
}

export async function ownerCurrencyAtCheck(
  c: Context,
  ownerId: string,
  vehicleId?: string
): Promise<string> {
  return (
    currencyAtCheck(c, ownerId, vehicleId) ||
    (await repos().preferences.getByUserId(ownerId))?.currencyUnit ||
    DEFAULT_CURRENCY
  );
}

const ISO_CURRENCIES = new Set(SHARED_CURRENCIES.currencies);

export function summaryInCurrency(
  summary: ExpenseSummary,
  currency: string
): ExpenseSummary & { currency?: string } {
  const data = expenseSummaryToApi(summary, minorUnitScale(currency));
  return ISO_CURRENCIES.has(currency) ? { ...data, currency } : data;
}

export function targetUnitsResolver(vehicles: readonly Vehicle[]): TargetUnitsResolver {
  return (vehicleName) => {
    const wanted = vehicleNameKey(vehicleName);
    const match =
      vehicles.find((v) => vehicleNameKey(v.id) === wanted) ??
      vehicles.find(
        (v) =>
          (v.nickname && vehicleNameKey(v.nickname) === wanted) ||
          vehicleNameKey(`${v.year} ${v.make} ${v.model}`) === wanted
      );
    if (!match) return {};
    return {
      distanceUnit: match.unitPreferences.distanceUnit,
      volumeUnit: match.unitPreferences.volumeUnit,
    };
  };
}

export async function scaleOf(currency: string | null, ownerId: string): Promise<number> {
  return currency ? minorUnitScale(currency) : repos().preferences.moneyScale(ownerId);
}

export function editedFuelFields(update: Partial<NewExpense>, existing: Expense) {
  const pick = <K extends 'category' | 'mileage' | 'volume' | 'fuelType'>(key: K) =>
    update[key] !== undefined ? (update[key] as Expense[K]) : existing[key];
  return {
    category: pick('category'),
    mileage: pick('mileage'),
    volume: pick('volume'),
    fuelType: pick('fuelType'),
  };
}

export function oneStatementEdit(
  existing: Expense,
  edit: {
    odometer: OdometerCheck | null;
    expectedUpdatedAt: Date | undefined;
    currency: string | null;
  }
): SeenExpense | null {
  const { odometer, expectedUpdatedAt, currency } = edit;
  if (currency === null || odometer !== null || existing.groupId !== null) return null;
  if (expectedUpdatedAt && expectedUpdatedAt.getTime() !== existing.updatedAt?.getTime()) {
    return null;
  }
  return {
    updatedAt: existing.updatedAt,
    ownerId: existing.userId,
    vehicleId: existing.vehicleId,
    currency,
    fallbackCurrency: DEFAULT_CURRENCY,
  };
}

export async function payerChange(
  c: Context,
  existing: Expense,
  vehicleId: string | undefined,
  requested: string | null | undefined
): Promise<{ paidByDriverId?: string | null }> {
  const target = vehicleId ?? existing.vehicleId;
  const movedCar = target !== existing.vehicleId;
  if (movedCar) await assertMayClearDriver(c, existing.vehicleId, existing.paidByDriverId);
  const paidBy = await attributedDriver(
    c,
    target,
    requested,
    movedCar ? null : existing.paidByDriverId
  );
  if (paidBy !== undefined) return { paidByDriverId: paidBy };
  return movedCar ? { paidByDriverId: null } : {};
}
