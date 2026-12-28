import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppHandle } from '../../../../db/handle';
import type { OdometerEntry } from '../../../../db/schema';
import { ConflictError, NotFoundError, OdometerChangedError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import {
  authorize,
  type ResourceOf,
  vehicleEntry,
  vehicleEntryActions,
  vehicleParam,
  withActions,
} from '../../../../permissions/authorize';
import { carAtCheck, requestResolver } from '../../../../permissions/grants';
import { buildPaginatedResponse, clampPagination } from '../../../../utils/pagination';
import { isValidTimeZone, zonedDayWindow } from '../../../../utils/time-zone';
import {
  commonSchemas,
  dateInput,
  MAX_ODOMETER_READING,
  noonAnchoredDateIsNotInTheFuture,
  ODOMETER_TOO_HIGH_MESSAGE,
  WHOLE_DISTANCE_MESSAGE,
  zValidator,
} from '../../../../utils/validation';
import { seesFinancials, vehicleAccess } from '../../../../utils/vehicle-access';
import { memberView } from '../../../drivers/attribution';
import { assertOdometerInOrder } from '../../../expenses/odometer-order';
import { expectedUpdatedAtSchema, type OdometerCheck } from '../../../expenses/validation';
import {
  authoredCoordinates,
  latE6Schema,
  lngE6Schema,
  PAIR_MESSAGE,
  POINT_KEYS,
  pairIsComplete,
  splitCoordinates,
  storedCoordinates,
} from '../../../location/point';
import { deleteWithPhotos } from '../../../photos/photo-service';
import { reminderTriggerService } from '../../../reminders/trigger-service';
import { attributedDriver } from './attribution';
import { readingCheck } from './odometer-repository';
import { referenceRepos } from './repos';

const routes = new Hono();

export const odometerCreateSchema = z.object({
  odometer: z
    .number()
    .int(WHOLE_DISTANCE_MESSAGE)
    .min(0, 'Odometer cannot be negative')
    .max(MAX_ODOMETER_READING, ODOMETER_TOO_HIGH_MESSAGE),
  recordedAt: dateInput.refine(noonAnchoredDateIsNotInTheFuture, {
    message: 'Date cannot be in the future',
  }),
  note: z.string().max(500).optional(),
});

const timeZoneSchema = z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional();

const bodyFields = odometerCreateSchema.extend({
  timeZone: timeZoneSchema,
  driverId: z.string().min(1).max(64).nullish(),
  location: z.string().max(200).nullish(),
  latE6: latE6Schema.nullish(),
  lngE6: lngE6Schema.nullish(),
});

const pointRefine = (data: { latE6?: number | null; lngE6?: number | null }) =>
  pairIsComplete({ lat: data.latE6, lng: data.lngE6 });
const POINT_MSG = { message: PAIR_MESSAGE, path: ['latE6'] };

const createBodySchema = bodyFields
  .extend({ clientId: z.string().min(1).max(64).optional() })
  .refine(pointRefine, POINT_MSG);

const updateSchema = bodyFields
  .partial()
  .extend({ expectedUpdatedAt: expectedUpdatedAtSchema })
  .refine(pointRefine, POINT_MSG);

function assertUnchanged(existing: OdometerEntry, expected: Date | undefined): void {
  if (expected && expected.getTime() !== existing.updatedAt?.getTime()) {
    throw new OdometerChangedError(existing.updatedAt);
  }
}

function entryView(c: Context, entry: OdometerEntry) {
  return withActions(
    memberView(c, entry.vehicleId, entry),
    vehicleEntryActions(c, 'odometer', entry)
  );
}

function replayFor(entry: OdometerEntry, vehicleId: string): OdometerEntry {
  if (entry.vehicleId !== vehicleId) {
    throw new ConflictError('This request was already used for a different reading');
  }
  return entry;
}

function inOrder(check: OdometerCheck | null) {
  return (tx: AppHandle) => assertOdometerInOrder(tx, check);
}

const fromEntry: ResourceOf = async (c) => {
  const entry = await referenceRepos().odometer.findById(c.req.param('id') ?? '');
  if (!entry) throw new NotFoundError('Odometer entry');
  return vehicleEntry(entry.vehicleId, entry.userId, entry.createdBy);
};

const listQuerySchema = z.object({
  ...commonSchemas.clampedPaginationFields,
});

routes.use('*', requireAuth);
routes.use('*', changeTracker);

routes.get(
  '/:vehicleId',
  zValidator('param', commonSchemas.vehicleIdParam),
  zValidator('query', listQuerySchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');

    const { ownerId } = await vehicleAccess(c, vehicleId);

    const { limit, offset } = clampPagination(query);

    const { data, totalCount } = await referenceRepos().odometer.findByVehicleIdPaginated(
      vehicleId,
      ownerId,
      limit,
      offset
    );

    const rows = data.map((entry) => entryView(c, entry));
    return c.json(buildPaginatedResponse(rows, totalCount, limit, offset));
  }
);

routes.get(
  '/:vehicleId/history',
  zValidator('param', commonSchemas.vehicleIdParam),
  zValidator('query', listQuerySchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const query = c.req.valid('query');

    const access = await vehicleAccess(c, vehicleId);

    const { limit, offset } = clampPagination(query);

    const { data, totalCount } = await referenceRepos().odometer.getHistory(
      vehicleId,
      access.ownerId,
      {
        limit,
        offset,
        hideFinancials: !seesFinancials(access),
        includeExpenses: requestResolver(c).can('vehicle.expense.read', {
          kind: 'vehicle',
          vehicleId,
        }).allow,
      }
    );

    const rows = data.map((row) => memberView(c, vehicleId, row));
    return c.json(buildPaginatedResponse(rows, totalCount, limit, offset));
  }
);

routes.get(
  '/entry/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromEntry),
  async (c) => {
    const { id } = c.req.valid('param');

    const entry = await referenceRepos().odometer.findById(id);
    if (!entry) throw new NotFoundError('Odometer entry');

    return c.json({ success: true, data: entryView(c, entry) });
  }
);

routes.post(
  '/:vehicleId',
  zValidator('param', commonSchemas.vehicleIdParam),
  zValidator('json', createBodySchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const user = c.get('user');
    const { vehicleId } = c.req.valid('param');
    const data = c.req.valid('json');

    const { ownerId } = await vehicleAccess(c, vehicleId);
    const driverId = await attributedDriver(c, vehicleId, data.driverId);

    const newEntry = {
      vehicleId,
      userId: ownerId,
      odometer: data.odometer,
      recordedAt: data.recordedAt,
      note: data.note ?? null,
      location: data.location ?? null,
      ...storedCoordinates(user.id, { latE6: data.latE6, lngE6: data.lngE6 }),
      driverId,
      createdBy: ownerId === user.id ? null : user.id,
      clientId: data.clientId ?? null,
    };
    const check = await readingCheck(
      vehicleId,
      data.odometer,
      data.recordedAt,
      data.timeZone,
      undefined,
      carAtCheck(c, vehicleId)?.vehicle
    );
    const create = async () =>
      (await referenceRepos().odometer.createIfClearlyInOrder(newEntry, check)) ??
      (await referenceRepos().odometer.createChecked(newEntry, inOrder(check)));
    const entry = replayFor(
      await create().catch(async (error: unknown) => {
        const replay =
          data.clientId && (await referenceRepos().odometer.findReplay(data.clientId, ownerId));
        if (!replay) throw error;
        return replay;
      }),
      vehicleId
    );

    await reminderTriggerService.recheckMileageReminders(ownerId, vehicleId, data.timeZone);

    return c.json(
      {
        success: true,
        data: entryView(c, entry),
        message: 'Odometer reading created',
      },
      201
    );
  }
);

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateSchema),
  authorize(fromEntry),
  async (c) => {
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    const existing = await referenceRepos().odometer.findById(id);
    if (!existing) throw new NotFoundError('Odometer entry');

    const { timeZone, driverId: requested, expectedUpdatedAt, ...edits } = data;
    assertUnchanged(existing, expectedUpdatedAt);
    const { coordinates, rest: fields } = splitCoordinates(edits, POINT_KEYS);
    const actorId = c.get('user').id;
    const authored = authoredCoordinates(existing, actorId, coordinates);
    const rest = { ...fields, ...storedCoordinates(actorId, authored) };
    const driverId = await attributedDriver(c, existing.vehicleId, requested, existing.driverId);
    const changes = driverId === undefined ? rest : { ...rest, driverId };
    const odometer = changes.odometer ?? existing.odometer;
    const recordedAt = changes.recordedAt ?? existing.recordedAt;
    const dayOf = (at: Date) => zonedDayWindow(at, timeZone ?? 'UTC').dayStart.getTime();
    const moved =
      odometer !== existing.odometer || dayOf(recordedAt) !== dayOf(existing.recordedAt);
    const updated = await referenceRepos().odometer.updateChecked(
      id,
      changes,
      inOrder(
        moved ? await readingCheck(existing.vehicleId, odometer, recordedAt, timeZone, id) : null
      ),
      { seen: existing.updatedAt, expected: expectedUpdatedAt }
    );

    await reminderTriggerService.recheckMileageReminders(
      existing.userId,
      updated.vehicleId,
      timeZone
    );

    return c.json({
      success: true,
      data: entryView(c, updated),
      message: 'Odometer reading updated',
    });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', z.object({ expectedUpdatedAt: expectedUpdatedAtSchema })),
  authorize(fromEntry),
  async (c) => {
    const { id } = c.req.valid('param');
    const { expectedUpdatedAt } = c.req.valid('query');

    const existing = await referenceRepos().odometer.findById(id);
    if (!existing) throw new NotFoundError('Odometer entry');
    assertUnchanged(existing, expectedUpdatedAt);

    await deleteWithPhotos(
      existing.userId,
      async () => [{ entityType: 'odometer_entry', entityIds: [id] }],
      () => referenceRepos().odometer.deleteIfUnchanged(id, expectedUpdatedAt)
    );

    return c.json({ success: true, message: 'Odometer reading deleted' });
  }
);

export { routes };
