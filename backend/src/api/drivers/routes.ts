import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import type { Vehicle } from '../../db/schema';
import { ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, vehicleParam } from '../../permissions/authorize';
import { carAtCheck, requestResolver } from '../../permissions/grants';
import { minorUnitScale } from '../../utils/money';
import { zValidator } from '../../utils/validation';
import { seesFinancials, vehicleAccess } from '../../utils/vehicle-access';
import { currencyAtCheck } from '../settings/money-scale';
import {
  applyBackfill,
  type BackfillRequest,
  planBackfill,
  recentBackfills,
  summarize,
  undoBackfill,
} from './backfill';
import type { Period } from './distance';
import {
  addGuestDriver,
  DRIVER_COLORS,
  type DriverView,
  enableCarShareInTwoStatements,
  findDriver,
  listDrivers,
  ownDriverId,
  setCarShare,
  updateDriver,
} from './repository';
import {
  balancesView,
  computeBalances,
  parseRules,
  rulesFor,
  rulesSchema,
  writeRules,
} from './split';
import { type CarShareData, driverStats, loadCarShareData } from './stats';

const vehicleIdParam = z.object({ vehicleId: z.string().min(1).max(64) });
const driverParam = vehicleIdParam.extend({ driverId: z.string().min(1).max(64) });
const name = z.string().trim().min(1, 'A driver needs a name').max(50);
const color = z.enum(DRIVER_COLORS);

const guestSchema = z.strictObject({ name, color: color.optional() });
const updateSchema = z.strictObject({
  name: name.optional(),
  color: color.optional(),
  archived: z.boolean().optional(),
});

function forCaller(c: Context, { userId, ...driver }: DriverView) {
  const own = userId !== null && userId === c.get('user').id;
  return { ...driver, guest: userId === null, ...(own && { userId }) };
}

async function callerDrivers(c: Context, vehicleId: string) {
  return (await listDrivers(appContext().asyncDb, vehicleId)).map((d) => forCaller(c, d));
}

function requireEnabled<T extends { carShareEnabled: boolean }>(car: T | null | undefined): T {
  if (!car?.carShareEnabled) throw new NotFoundError('Car sharing');
  return car;
}

async function requireCarShare(c: Context, vehicleId: string): Promise<Vehicle> {
  return requireEnabled(
    carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId))
  );
}

const allowed = () => {};

async function carShareData(
  c: Context,
  vehicleId: string,
  period: Period,
  permitted: () => void = allowed
): Promise<CarShareData> {
  const known = carAtCheck(c, vehicleId)?.vehicle;
  if (known) {
    requireEnabled(known);
    permitted();
  }
  const { asyncDb } = appContext();
  const data = await loadCarShareData(asyncDb, vehicleId, period);
  if (!known) {
    requireEnabled(data.car);
    permitted();
  }
  const seen = data.car ? currencyAtCheck(c, data.car.userId, vehicleId) : null;
  if (seen === null || minorUnitScale(seen) === data.scale) return data;
  return loadCarShareData(asyncDb, vehicleId, period);
}

function ownDriverIn(c: Context, data: CarShareData): string | null {
  const userId = c.get('user').id;
  return data.drivers.find((d) => d.userId === userId && !d.archived)?.id ?? null;
}

async function callerDriverId(c: Context, vehicleId: string): Promise<string | null> {
  const car = carAtCheck(c, vehicleId);
  if (car) return car.ownDriverId;
  return ownDriverId(appContext().asyncDb, vehicleId, c.get('user').id);
}

export const driverRoutes = new Hono();
driverRoutes.use('*', requireAuth);
driverRoutes.use('*', changeTracker);

driverRoutes.get(
  '/',
  zValidator('param', vehicleIdParam),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    return c.json({ success: true, data: await callerDrivers(c, vehicleId) });
  }
);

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

function periodOf(query: z.infer<typeof statsQuery>): Period {
  const to = query.to ? Date.parse(query.to) : Date.now();
  const from = query.from ? Date.parse(query.from) : to - 30 * DAY;
  return { from, to };
}

driverRoutes.get(
  '/stats',
  zValidator('param', vehicleIdParam),
  zValidator('query', statsQuery),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');
    const resolver = requestResolver(c);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    const data = await carShareData(c, vehicleId, periodOf(query));
    return c.json({
      success: true,
      data: driverStats(data, {
        withEstimates: query.estimates === 'true',
        viewerUserId: c.get('user').id,
        everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
        includeCarCosts: resolver.can('vehicle.expense.read', vehicle).allow,
      }),
    });
  }
);

driverRoutes.get(
  '/rules',
  zValidator('param', vehicleIdParam),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const car = await requireCarShare(c, vehicleId);
    const everyone = requestResolver(c).can('vehicle.driver_stats.read', {
      kind: 'vehicle',
      vehicleId,
    }).allow;
    const own = await callerDriverId(c, vehicleId);
    const rules = parseRules(car.carShareRules);
    return c.json({ success: true, data: rulesFor(rules, everyone, own) });
  }
);

driverRoutes.put(
  '/rules',
  zValidator('param', vehicleIdParam),
  zValidator('json', rulesSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const { asyncDb } = appContext();
    const rules = c.req.valid('json');
    const active = new Set(
      (await listDrivers(asyncDb, vehicleId)).filter((d) => !d.archived).map((d) => d.id)
    );
    for (const rule of [rules.running, rules.ownership]) {
      if (rule.kind === 'fixed' && Object.keys(rule.shares).some((id) => !active.has(id))) {
        throw new ValidationError('Fixed shares can only name active drivers of this vehicle');
      }
    }
    await writeRules(asyncDb, vehicleId, rules);
    return c.json({ success: true, data: rules });
  }
);

driverRoutes.get(
  '/balances',
  zValidator('param', vehicleIdParam),
  zValidator('query', statsQuery),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');
    const resolver = requestResolver(c);
    const vehicle = { kind: 'vehicle' as const, vehicleId };
    const data = await carShareData(c, vehicleId, periodOf(query), () => {
      if (!resolver.can('vehicle.expense.read', vehicle).allow) {
        throw new ForbiddenError("You don't have permission to see this vehicle's costs");
      }
    });
    const access = await vehicleAccess(c, vehicleId);
    const result = computeBalances(data, parseRules(data.car?.carShareRules), {
      hideFinancials: !seesFinancials(access),
    });
    return c.json({
      success: true,
      data: balancesView(result, {
        everyone: resolver.can('vehicle.driver_stats.read', vehicle).allow,
        ownDriver: ownDriverIn(c, data),
        scale: data.scale,
      }),
    });
  }
);

driverRoutes.post(
  '/',
  zValidator('param', vehicleIdParam),
  zValidator('json', guestSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const { asyncDb } = appContext();
    const id = await addGuestDriver(asyncDb, vehicleId, c.req.valid('json'), c.get('user').id);
    const created = (await callerDrivers(c, vehicleId)).find((d) => d.id === id);
    return c.json({ success: true, data: created }, 201);
  }
);

const backfillSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('logged') }),
  z
    .strictObject({
      mode: z.literal('range'),
      driverId: z.string().min(1).max(64),
      from: z.iso.datetime({ offset: true }),
      to: z.iso.datetime({ offset: true }),
    })
    .refine((q) => Date.parse(q.from) <= Date.parse(q.to), {
      message: 'The range must start before it ends',
      path: ['from'],
    }),
]);

async function backfillRequest(
  vehicleId: string,
  body: z.infer<typeof backfillSchema>
): Promise<BackfillRequest> {
  if (body.mode === 'logged') return body;
  const driver = await findDriver(appContext().asyncDb, vehicleId, body.driverId);
  if (!driver || driver.archivedAt !== null) {
    throw new ValidationError("That driver doesn't drive this vehicle");
  }
  return { ...body, from: Date.parse(body.from), to: Date.parse(body.to) };
}

async function hidesFinancials(c: Context, vehicleId: string): Promise<boolean> {
  return !seesFinancials(await vehicleAccess(c, vehicleId));
}

driverRoutes.get(
  '/backfill',
  zValidator('param', vehicleIdParam),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    return c.json({ success: true, data: await recentBackfills(appContext().asyncDb, vehicleId) });
  }
);

driverRoutes.post(
  '/backfill/preview',
  zValidator('param', vehicleIdParam),
  zValidator('json', backfillSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const { asyncDb } = appContext();
    const hide = await hidesFinancials(c, vehicleId);
    const request = await backfillRequest(vehicleId, c.req.valid('json'));
    const planned = await planBackfill(asyncDb, vehicleId, request, hide);
    return c.json({ success: true, data: await summarize(asyncDb, vehicleId, planned) });
  }
);

driverRoutes.post(
  '/backfill',
  zValidator('param', vehicleIdParam),
  zValidator('json', backfillSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const { asyncDb } = appContext();
    const body = c.req.valid('json');
    const userId = c.get('user').id;
    const hide = await hidesFinancials(c, vehicleId);
    const request = await backfillRequest(vehicleId, body);
    const planned = await planBackfill(asyncDb, vehicleId, request, hide);
    const { batchId, entries } = await applyBackfill(
      asyncDb,
      vehicleId,
      body.mode,
      planned,
      userId,
      hide
    );
    const data = { batchId, ...(await summarize(asyncDb, vehicleId, entries)) };
    return c.json({ success: true, data }, batchId ? 201 : 200);
  }
);

driverRoutes.post(
  '/backfill/:batchId/undo',
  zValidator('param', vehicleIdParam.extend({ batchId: z.string().min(1).max(64) })),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId, batchId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const hide = await hidesFinancials(c, vehicleId);
    const reverted = await undoBackfill(appContext().asyncDb, vehicleId, batchId, hide);
    return c.json({ success: true, data: { reverted } });
  }
);

driverRoutes.patch(
  '/:driverId',
  zValidator('param', driverParam),
  zValidator('json', updateSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId, driverId } = c.req.valid('param');
    await requireCarShare(c, vehicleId);
    const { asyncDb } = appContext();
    const driver = await findDriver(asyncDb, vehicleId, driverId);
    if (!driver) throw new NotFoundError('Driver');
    const { name: newName, color: newColor, archived } = c.req.valid('json');
    if (driver.userId && (newName !== undefined || archived !== undefined)) {
      throw new ValidationError(
        "A member's name and access follow their account and share, so only the colour can change"
      );
    }
    await updateDriver(asyncDb, driverId, {
      ...(newName !== undefined && { name: newName }),
      ...(newColor !== undefined && { color: newColor }),
      ...(archived !== undefined && { archivedAt: archived ? new Date() : null }),
    });
    const updated = (await callerDrivers(c, vehicleId)).find((d) => d.id === driverId);
    return c.json({ success: true, data: updated });
  }
);

export const carShareRoutes = new Hono();
carShareRoutes.use('*', requireAuth);
carShareRoutes.use('*', changeTracker);

carShareRoutes.put(
  '/',
  zValidator('param', vehicleIdParam),
  zValidator('json', z.strictObject({ enabled: z.boolean() })),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const { enabled } = c.req.valid('json');
    const { asyncDb } = appContext();
    const enabledDrivers = enabled ? await enableCarShareInTwoStatements(asyncDb, vehicleId) : null;
    if (enabledDrivers) {
      return c.json({
        success: true,
        data: { enabled, drivers: enabledDrivers.map((d) => forCaller(c, d)) },
      });
    }
    await setCarShare(asyncDb, vehicleId, enabled);
    return c.json({
      success: true,
      data: { enabled, drivers: enabled ? await callerDrivers(c, vehicleId) : [] },
    });
  }
);
