import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { carChangedHands } from '../../db/row-locks';
import type { Trip } from '../../db/schema';
import { NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import {
  authorize,
  bodyCarIds,
  deferrable,
  queryVehicleOrOwnAccount,
  type ResourceOf,
  vehicleEntry,
  vehicleEntryActions,
} from '../../permissions/authorize';
import { carAtCheck, loadResolver, vehicleResources } from '../../permissions/grants';
import { DEFAULT_UNIT_PREFERENCES, parseUnitPreferences } from '../../types';
import { buildPaginatedResponse, clampPagination } from '../../utils/pagination';
import { readJsonBody } from '../../utils/request-body';
import { buildTripSummary } from '../../utils/trip-summary';
import { convertDistance } from '../../utils/unit-conversions';
import { commonSchemas, zValidator } from '../../utils/validation';
import { readableVehiclesAtCheck, vehicleAccess } from '../../utils/vehicle-access';
import { attributedDriver, hideDriverFields } from '../drivers/attribution';
import {
  authoredCoordinates,
  splitCoordinates,
  storedCoordinates,
  TRIP_POINT_KEYS,
} from '../location/point';
import { seesLocation, withoutHiddenLocation } from '../location/visibility';
import { authorizedOwner } from '../vehicles/authorized-owner';
import { savedCheckins } from './checkins';
import {
  createTrip,
  deleteTrip,
  STALE_TRIP,
  saveTripEdit,
  tripChangedWhileSaving,
} from './service';
import {
  createTripSchema,
  draftVehicleQuerySchema,
  TRIP_PURPOSES,
  tripTimeZoneSchema,
  updateTripSchema,
} from './validation';

const routes = new Hono();

const listQuerySchema = z.object({
  ...commonSchemas.clampedPaginationFields,
  vehicleId: z.string().min(1).optional(),
  purpose: z.enum(TRIP_PURPOSES).optional(),
});

// z.coerce.boolean treats any non-empty string as true, so parse the enum instead.
const deleteQuerySchema = z.object({
  keepOdometer: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v !== 'false'),
  timeZone: tripTimeZoneSchema,
});

const summaryQuerySchema = z.object({
  vehicleId: z.string().min(1).optional(),
  rate: z.coerce.number().min(0).optional(),
});

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const fromBodyVehicle: ResourceOf = deferrable(
  async (c) => ({
    kind: 'vehicle',
    vehicleId: (await readJsonBody<{ vehicleId: string }>(c)).vehicleId,
  }),
  (c) => bodyCarIds(c, 'vehicleId')
);

const fromQueryVehicle = queryVehicleOrOwnAccount('vehicleId', 'mine');

const fromRequiredQueryVehicle = queryVehicleOrOwnAccount('vehicleId');

const tripLoads = new WeakMap<Context, Promise<Trip | null>>();

function storedTrip(c: Context): Promise<Trip | null> {
  let loading = tripLoads.get(c);
  if (!loading) {
    loading = repos().trips.findById(c.req.param('id') ?? '');
    tripLoads.set(c, loading);
  }
  return loading;
}

async function tripOf(c: Context): Promise<Trip> {
  const trip = await storedTrip(c);
  if (!trip) throw new NotFoundError('Trip');
  return trip;
}

const fromTrip: ResourceOf = deferrable(
  async (c) => {
    const trip = await tripOf(c);
    return vehicleEntry(trip.vehicleId, trip.userId, trip.createdBy);
  },
  () => 'mine'
);

async function tripReadableVehicles(c: Context) {
  return (await readableVehiclesAtCheck(c)).filter((v) => v.seesTrips);
}

function withoutDriver(trip: Trip): Trip {
  const { driverId: _driverId, ...rest } = trip;
  return rest as Trip;
}

async function present(c: Context, rows: Trip[]) {
  const userId = c.get('user').id;
  await loadResolver(c, vehicleResources(new Set(rows.map((trip) => trip.vehicleId))));
  return rows.map((trip) => {
    const actions = vehicleEntryActions(c, 'trip', trip);
    if (trip.userId === userId) return { ...trip, ...actions };
    const {
      userId: _userId,
      createdBy: _createdBy,
      ...shared
    } = withoutHiddenLocation(c, trip.vehicleId, trip);
    return { ...shared, ...actions };
  });
}

async function ownerOf(c: Context, vehicleId: string | undefined): Promise<string> {
  return vehicleId ? (await vehicleAccess(c, vehicleId)).ownerId : c.get('user').id;
}

routes.post('/', zValidator('json', createTripSchema), authorize(fromBodyVehicle), async (c) => {
  const user = c.get('user');
  const data = c.req.valid('json');

  const ownerId = await ownerOf(c, data.vehicleId);
  const driverId = await attributedDriver(c, data.vehicleId, data.driverId);
  const car = carAtCheck(c, data.vehicleId)?.vehicle;
  const ownCar = car && ownerId === user.id && car.userId === user.id ? car : undefined;
  const trip = await createTrip(
    ownerId,
    { ...data, driverId },
    ownerId === user.id ? null : user.id,
    undefined,
    ownCar
  );

  return c.json(
    {
      success: true,
      data: (await present(c, [hideDriverFields(c, trip.vehicleId, trip)]))[0],
      message: 'Trip created',
    },
    201
  );
});

routes.get('/', zValidator('query', listQuerySchema), authorize(fromQueryVehicle), async (c) => {
  const query = c.req.valid('query');
  const { limit, offset } = clampPagination(query);

  if (!query.vehicleId) {
    const readable = await tripReadableVehicles(c);
    const { data, totalCount } = await repos().trips.findReadablePaginated(
      readable,
      limit,
      offset,
      query.purpose
    );
    const seesDrivers = new Set(readable.filter((v) => v.seesDrivers).map((v) => v.vehicleId));
    const rows = data.map((trip) => (seesDrivers.has(trip.vehicleId) ? trip : withoutDriver(trip)));
    return c.json(buildPaginatedResponse(await present(c, rows), totalCount, limit, offset));
  }

  const ownerId = await ownerOf(c, query.vehicleId);
  const { data, totalCount } = await repos().trips.findByUserIdPaginated(ownerId, limit, offset, {
    vehicleId: query.vehicleId,
    purpose: query.purpose,
  });
  const rows = data.map((trip) => hideDriverFields(c, trip.vehicleId, trip));
  return c.json(buildPaginatedResponse(await present(c, rows), totalCount, limit, offset));
});

routes.get(
  '/summary',
  zValidator('query', summaryQuerySchema),
  authorize(fromQueryVehicle),
  async (c) => {
    const user = c.get('user');
    const { vehicleId, rate } = c.req.valid('query');

    const ownerId = await ownerOf(c, vehicleId);
    const readable = vehicleId ? null : await tripReadableVehicles(c);
    const [totals, prefs] = await Promise.all([
      readable
        ? repos().trips.totalsReadable(readable)
        : repos().trips.totalsByVehicle(vehicleId ?? '', ownerId),
      repos().preferences.getOrCreate(user.id),
    ]);
    const userUnit = (parseUnitPreferences(prefs.unitPreferences) ?? DEFAULT_UNIT_PREFERENCES)
      .distanceUnit;

    const summary = buildTripSummary(
      totals,
      rate ?? prefs.businessMileageRate ?? 0,
      (distance, total) => convertDistance(distance, total.distanceUnit, userUnit)
    );
    return c.json({ success: true, data: summary });
  }
);

const MAX_EDIT_ATTEMPTS = 3;

type TripUpdateBody = Omit<z.infer<typeof updateTripSchema>, 'timeZone'>;

async function tripChanges(c: Context, existing: Trip, data: TripUpdateBody) {
  const { driverId: requested, ...edits } = data;
  const { coordinates, rest } = splitCoordinates(edits, TRIP_POINT_KEYS);
  const actorId = c.get('user').id;
  const authored = authoredCoordinates(existing, actorId, coordinates);
  const changes = { ...rest, ...storedCoordinates(actorId, authored) };
  const driverId = await attributedDriver(c, existing.vehicleId, requested, existing.driverId);
  return driverId === undefined ? changes : { ...changes, driverId };
}

async function saveEdit(
  c: Context,
  seen: Trip,
  ownerId: string,
  data: TripUpdateBody,
  timeZone: string | undefined
): Promise<Trip> {
  let current = seen;
  for (let attempt = 1; ; attempt++) {
    const saved = await saveTripEdit(
      ownerId,
      current,
      await tripChanges(c, current, data),
      timeZone
    );
    if (saved !== STALE_TRIP) return saved;
    if (attempt === MAX_EDIT_ATTEMPTS) throw tripChangedWhileSaving();
    const fresh = await repos().trips.findById(current.id);
    if (!fresh || fresh.userId !== ownerId) throw new NotFoundError('Trip');
    if (fresh.vehicleId !== seen.vehicleId) throw carChangedHands();
    current = fresh;
  }
}

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateTripSchema),
  authorize(fromTrip),
  async (c) => {
    const { timeZone, ...data } = c.req.valid('json');

    const existing = await tripOf(c);
    const ownerId = await authorizedOwner(c, existing);
    const updated = await saveEdit(c, existing, ownerId, data, timeZone);
    return c.json({
      success: true,
      data: (await present(c, [hideDriverFields(c, updated.vehicleId, updated)]))[0],
      message: 'Trip updated',
    });
  }
);

routes.get(
  '/:id/checkins',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', draftVehicleQuerySchema),
  authorize(fromRequiredQueryVehicle),
  async (c) => {
    const { id } = c.req.valid('param');
    const { vehicleId } = c.req.valid('query');
    const route = await savedCheckins(appContext().asyncDb, id, vehicleId);
    if (!route) throw new NotFoundError('Trip');
    const shown = seesLocation(c, vehicleId, route);
    return c.json({
      success: true,
      data: { points: shown ? route.points : [], hidden: !shown },
    });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', deleteQuerySchema),
  authorize(fromTrip),
  async (c) => {
    const { keepOdometer, timeZone } = c.req.valid('query');

    const existing = await tripOf(c);
    const ownerId = await authorizedOwner(c, existing);

    await deleteTrip(ownerId, existing, { keepOdometer, timeZone });
    return c.json({ success: true, message: 'Trip deleted' });
  }
);

export { present as presentTrips, routes };
