import { Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../../../app-context';
import { ForbiddenError, NotFoundError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import { authorize, vehicleParam } from '../../../../permissions/authorize';
import { requestResolver } from '../../../../permissions/grants';
import { zValidator } from '../../../../utils/validation';
import { seesFinancials, vehicleAccess } from '../../../../utils/vehicle-access';
import { ownDriverId } from './dev-drivers-repository';
import { balancesView, computeBalances, readRules, rulesFor } from './dev-split';
import { driverStats } from './dev-stats';

export const DEV_REFERENCE_SHA = '06bf0234a58105cdb7afa10ad1433b0e5da01008';

const vehicleIdParam = z.object({ vehicleId: z.string().min(1).max(64) });

async function requireCarShare(vehicleId: string): Promise<void> {
  const vehicle = await repos().vehicles.findById(vehicleId);
  if (!vehicle?.carShareEnabled) throw new NotFoundError('Car sharing');
}

export const devDriverRoutes = new Hono();
devDriverRoutes.use('*', requireAuth);
devDriverRoutes.use('*', changeTracker);

const DAY = 24 * 60 * 60 * 1000;
const statsQuery = z
  .object({
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    estimates: z.enum(['true', 'false']).default('true'),
  })
  .refine((q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to), {
    message: 'The period must start before it ends',
    path: ['from'],
  });

devDriverRoutes.get(
  '/stats',
  zValidator('param', vehicleIdParam),
  zValidator('query', statsQuery),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');
    const { asyncDb } = appContext();
    const car = await repos().vehicles.findById(vehicleId);
    if (!car?.carShareEnabled) throw new NotFoundError('Car sharing');
    const to = query.to ? Date.parse(query.to) : Date.now();
    const from = query.from ? Date.parse(query.from) : to - 30 * DAY;
    const resolver = requestResolver(c);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    const scale = await repos().preferences.moneyScale(car.userId);
    return c.json({
      success: true,
      data: await driverStats(asyncDb, vehicleId, {
        period: { from, to },
        withEstimates: query.estimates === 'true',
        viewerUserId: c.get('user').id,
        everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
        includeCarCosts: resolver.can('vehicle.expense.read', vehicle).allow,
        scale,
      }),
    });
  }
);

devDriverRoutes.get(
  '/rules',
  zValidator('param', vehicleIdParam),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(vehicleId);
    const { asyncDb } = appContext();
    const everyone = requestResolver(c).can('vehicle.driver_stats.read', {
      kind: 'vehicle',
      vehicleId,
    }).allow;
    const own = await ownDriverId(asyncDb, vehicleId, c.get('user').id);
    const rules = await readRules(asyncDb, vehicleId);
    return c.json({ success: true, data: rulesFor(rules, everyone, own) });
  }
);

devDriverRoutes.get(
  '/balances',
  zValidator('param', vehicleIdParam),
  zValidator('query', statsQuery),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');
    const { asyncDb } = appContext();
    await requireCarShare(vehicleId);
    const resolver = requestResolver(c);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    if (!resolver.can('vehicle.expense.read', vehicle).allow) {
      throw new ForbiddenError("You don't have permission to see this vehicle's costs");
    }
    const userId = c.get('user').id;
    const access = await vehicleAccess(c, vehicleId);
    const to = query.to ? Date.parse(query.to) : Date.now();
    const from = query.from ? Date.parse(query.from) : to - 30 * DAY;
    const result = await computeBalances(asyncDb, vehicleId, {
      period: { from, to },
      hideFinancials: !seesFinancials(access),
    });
    return c.json({
      success: true,
      data: balancesView(result, {
        everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
        ownDriver: await ownDriverId(asyncDb, vehicleId, userId),
        scale: await repos().preferences.moneyScale(access.ownerId),
      }),
    });
  }
);
