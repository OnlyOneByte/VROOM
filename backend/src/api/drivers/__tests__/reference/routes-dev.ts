import { appContext, repos } from '../../../../app-context';
import { AppError, ForbiddenError, NotFoundError } from '../../../../errors';
import { loadingResolverFor } from '../../../../permissions/grants';
import type { LoadingResolver } from '../../../../permissions/resolve';
import { accessFrom, seesFinancials } from '../../../../utils/vehicle-access';
import { ownDriverId } from '../../repository';
import { balancesView, computeBalances, readRules, rulesFor } from './split-dev';
import { driverStats } from './stats-dev';

export const REFERENCE_COMMIT = 'a44a191a1c0039f5078911f9f54094dcd443ef12';

export interface PeriodQuery {
  from?: string;
  to?: string;
  estimates?: 'true' | 'false';
}

export type ReferenceAnswer = { status: 200; data: unknown } | { status: number; message: string };

const DAY = 24 * 60 * 60 * 1000;

async function answer(run: () => Promise<unknown>): Promise<ReferenceAnswer> {
  try {
    return { status: 200, data: await run() };
  } catch (error) {
    if (error instanceof AppError) return { status: error.statusCode, message: error.message };
    throw error;
  }
}

async function resolverOf(userId: string, vehicleId: string): Promise<LoadingResolver> {
  const resolver = await loadingResolverFor(userId);
  await resolver.load([{ kind: 'vehicle', vehicleId }]);
  return resolver;
}

async function requireCarShare(vehicleId: string): Promise<void> {
  const vehicle = await repos().vehicles.findById(vehicleId);
  if (!vehicle?.carShareEnabled) throw new NotFoundError('Car sharing');
}

function periodOf(query: PeriodQuery) {
  const to = query.to ? Date.parse(query.to) : Date.now();
  const from = query.from ? Date.parse(query.from) : to - 30 * DAY;
  return { from, to };
}

export function referenceStats(
  vehicleId: string,
  userId: string,
  query: PeriodQuery
): Promise<ReferenceAnswer> {
  return answer(async () => {
    const { asyncDb } = appContext();
    const car = await repos().vehicles.findById(vehicleId);
    if (!car?.carShareEnabled) throw new NotFoundError('Car sharing');
    const resolver = await resolverOf(userId, vehicleId);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    const scale = await repos().preferences.moneyScale(car.userId);
    return await driverStats(asyncDb, vehicleId, {
      period: periodOf(query),
      withEstimates: (query.estimates ?? 'true') === 'true',
      viewerUserId: userId,
      everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
      includeCarCosts: resolver.can('vehicle.expense.read', vehicle).allow,
      scale,
    });
  });
}

export function referenceRules(vehicleId: string, userId: string): Promise<ReferenceAnswer> {
  return answer(async () => {
    await requireCarShare(vehicleId);
    const { asyncDb } = appContext();
    const resolver = await resolverOf(userId, vehicleId);
    const everyone = resolver.can('vehicle.driver_stats.read', {
      kind: 'vehicle',
      vehicleId,
    }).allow;
    const own = await ownDriverId(asyncDb, vehicleId, userId);
    const rules = await readRules(asyncDb, vehicleId);
    return rulesFor(rules, everyone, own);
  });
}

export function referenceBalances(
  vehicleId: string,
  userId: string,
  query: PeriodQuery
): Promise<ReferenceAnswer> {
  return answer(async () => {
    const { asyncDb } = appContext();
    await requireCarShare(vehicleId);
    const resolver = await resolverOf(userId, vehicleId);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    if (!resolver.can('vehicle.expense.read', vehicle).allow) {
      throw new ForbiddenError("You don't have permission to see this vehicle's costs");
    }
    const access = accessFrom(resolver, vehicleId, userId);
    if (!access) throw new NotFoundError('Vehicle');
    const result = await computeBalances(asyncDb, vehicleId, {
      period: periodOf(query),
      hideFinancials: !seesFinancials(access),
    });
    return balancesView(result, {
      everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
      ownDriver: await ownDriverId(asyncDb, vehicleId, userId),
      scale: await repos().preferences.moneyScale(access.ownerId),
    });
  });
}
