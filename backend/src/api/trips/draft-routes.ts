import { type Context, Hono } from 'hono';
import { appContext, repos } from '../../app-context';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import type { TripDraft } from '../../db/schema';
import { ForbiddenError, NotFoundError, ValidationError } from '../../errors';
import { changeTracker, markNothingChanged, requireAuth } from '../../middleware';
import {
  authoredBy,
  authorize,
  bodyCarIds,
  deferrable,
  queryVehicleOrOwnAccount,
  type ResourceOf,
  vehicleEntry,
} from '../../permissions/authorize';
import {
  carAtCheck,
  loadResolver,
  requestResolver,
  vehicleResources,
} from '../../permissions/grants';
import { logger } from '../../utils/logger';
import { readJsonBody } from '../../utils/request-body';
import { commonSchemas, zValidator } from '../../utils/validation';
import { readableVehiclesAtCheck, vehicleAccess } from '../../utils/vehicle-access';
import { attributedDriver, hideDriverFields } from '../drivers/attribution';
import { withoutHiddenTripInProgress } from '../location/visibility';
import { addCheckins, startedDraft } from './checkins';
import { discardDraft, findDraft, readableDrafts, startDraft } from './drafts';
import { presentTrips } from './routes';
import { createTrip } from './service';
import {
  addCheckinsSchema,
  draftVehicleQuerySchema,
  endDraftSchema,
  startDraftSchema,
  type TripPurpose,
} from './validation';

const routes = new Hono();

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

async function present(c: Context, rows: TripDraft[]) {
  const me = c.get('user').id;
  await loadResolver(c, vehicleResources(new Set(rows.map((row) => row.vehicleId))));
  return rows.map((draft) => {
    const entry = vehicleEntry(draft.vehicleId, draft.userId, draft.createdBy);
    const canEnd =
      authoredBy(draft, me) && requestResolver(c).can('vehicle.trip.write', entry).allow;
    const shown = withoutHiddenTripInProgress(
      c,
      draft.vehicleId,
      hideDriverFields(c, draft.vehicleId, draft)
    );
    if (draft.userId === me) return { ...shown, canEnd };
    const { userId: _userId, createdBy: _createdBy, ...shared } = shown;
    return { ...shared, canEnd };
  });
}

routes.get(
  '/',
  zValidator('query', draftVehicleQuerySchema.partial()),
  authorize(fromQueryVehicle),
  async (c) => {
    const { vehicleId } = c.req.valid('query');
    const db = appContext().asyncDb;
    const readable = vehicleId
      ? [{ vehicleId, ownerId: (await vehicleAccess(c, vehicleId)).ownerId }]
      : (await readableVehiclesAtCheck(c)).filter((v) => v.seesTrips);
    return c.json({ success: true, data: await present(c, await readableDrafts(db, readable)) });
  }
);

routes.post('/', zValidator('json', startDraftSchema), authorize(fromBodyVehicle), async (c) => {
  const actorId = c.get('user').id;
  const { driverId: requested, startedAt, ...data } = c.req.valid('json');
  const ownerId = (await vehicleAccess(c, data.vehicleId)).ownerId;
  const driverId = await attributedDriver(c, data.vehicleId, requested);
  const draft = await startDraft(appContext().asyncDb, {
    ...data,
    ownerId,
    actorId,
    driverId: driverId ?? null,
    startedAt: startedAt ?? new Date(),
  });
  const [shown] = await present(c, [draft]);
  return c.json({ success: true, data: shown, message: 'Trip started' }, 201);
});

async function alreadyEnded(
  c: Context,
  id: string,
  vehicleId: string,
  missing: unknown = new NotFoundError('Trip in progress')
): Promise<Response> {
  const trip = await repos().trips.findById(id);
  if (!trip || trip.vehicleId !== vehicleId || !authoredBy(trip, c.get('user').id)) {
    throw missing;
  }
  const [shown] = await presentTrips(c, [hideDriverFields(c, trip.vehicleId, trip)]);
  return c.json({ success: true, data: shown, message: 'Trip saved' });
}

async function endedByAnotherRequest(
  c: Context,
  id: string,
  vehicleId: string,
  error: unknown
): Promise<Response> {
  const response = await alreadyEnded(c, id, vehicleId, error);
  logger.warn('Trip end lost a race with another end of the same trip', {
    tripId: id,
    error: error instanceof Error ? error.message : String(error),
  });
  return response;
}

routes.post(
  '/:id/end',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', endDraftSchema),
  authorize(fromBodyVehicle),
  async (c) => {
    const { id } = c.req.valid('param');
    const { vehicleId, endedAt, gpsDistanceM, endLatE6, endLngE6, ...rest } = c.req.valid('json');
    const actorId = c.get('user').id;
    const draft = await findDraft(appContext().asyncDb, id, vehicleId);
    if (!draft) return alreadyEnded(c, id, vehicleId);
    if (!authoredBy(draft, actorId)) throw new ForbiddenError();
    if (rest.endOdometer < draft.startOdometer) {
      throw new ValidationError('endOdometer must be greater than or equal to startOdometer');
    }
    const finishedAt = endedAt ?? new Date();
    if (finishedAt.getTime() < draft.startedAt.getTime()) {
      throw new ValidationError('A trip cannot end before it started');
    }
    const startedBy = draft.createdBy ?? draft.userId;
    const car = carAtCheck(c, vehicleId)?.vehicle;
    const ownCar = car && draft.userId === actorId && car.userId === actorId ? car : undefined;
    const trip = await createTrip(
      draft.userId,
      {
        ...rest,
        vehicleId,
        startOdometer: draft.startOdometer,
        purpose: draft.purpose as TripPurpose,
        startLocation: draft.startLocation ?? undefined,
        note: rest.note ?? draft.note ?? undefined,
        driverId: draft.driverId,
        startLatE6: draft.startLatE6 ?? undefined,
        startLngE6: draft.startLngE6 ?? undefined,
        ...(startedBy === actorId && { endLatE6, endLngE6 }),
      },
      draft.createdBy,
      undefined,
      ownCar,
      {
        id: draft.id,
        startedAt: draft.startedAt,
        endedAt: finishedAt,
        gpsDistanceM: gpsDistanceM ?? null,
        locPrecision: draft.locPrecision,
        clientId: draft.clientId,
      }
    ).catch((error: unknown) => endedByAnotherRequest(c, id, vehicleId, error));
    if (trip instanceof Response) return trip;
    const [shown] = await presentTrips(c, [hideDriverFields(c, trip.vehicleId, trip)]);
    return c.json({ success: true, data: shown, message: 'Trip saved' }, 201);
  }
);

async function sqliteDraftState(
  db: AsyncAppDatabase,
  id: string,
  vehicleId: string,
  actorId: string
): Promise<'missing' | 'started' | 'other'> {
  const draft = await findDraft(db, id, vehicleId);
  if (!draft) return 'missing';
  return startedDraft(draft, actorId) ? 'started' : 'other';
}

routes.post(
  '/:id/checkins',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', addCheckinsSchema),
  authorize(fromBodyVehicle),
  async (c) => {
    const { id } = c.req.valid('param');
    const { vehicleId, points } = c.req.valid('json');
    const actorId = c.get('user').id;
    const db = appContext().asyncDb;
    const { saved, draft } = await addCheckins(db, id, vehicleId, actorId, points);
    if (saved === 0) {
      const found = draft ?? (await sqliteDraftState(db, id, vehicleId, actorId));
      if (found === 'missing') throw new NotFoundError('Trip in progress');
      if (found === 'other') throw new ForbiddenError();
      markNothingChanged(c);
    }
    return c.json({ success: true, data: { saved } });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', draftVehicleQuerySchema),
  authorize(fromRequiredQueryVehicle),
  async (c) => {
    const { id } = c.req.valid('param');
    const { vehicleId } = c.req.valid('query');
    const db = appContext().asyncDb;
    if (await discardDraft(db, id, vehicleId, c.get('user').id)) {
      return c.json({ success: true, message: 'Trip discarded' });
    }
    if (await findDraft(db, id, vehicleId)) throw new ForbiddenError();
    throw new NotFoundError('Trip in progress');
  }
);

export { routes as tripDraftRoutes };
