import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { repos } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { carChangedHands } from '../../db/row-locks';
import type { OdometerEntry } from '../../db/schema';
import { ConflictError, NotFoundError, OdometerChangedError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import {
  authorize,
  deferrable,
  type ResourceOf,
  vehicleEntry,
  vehicleEntryActions,
  vehicleParam,
  withActions,
} from '../../permissions/authorize';
import { carAtCheck, requestResolver } from '../../permissions/grants';
import { buildPaginatedResponse, clampPagination } from '../../utils/pagination';
import { isValidTimeZone, zonedDayWindow } from '../../utils/time-zone';
import {
  commonSchemas,
  dateInput,
  MAX_ODOMETER_READING,
  noonAnchoredDateIsNotInTheFuture,
  ODOMETER_TOO_HIGH_MESSAGE,
  WHOLE_DISTANCE_MESSAGE,
  zValidator,
} from '../../utils/validation';
import { seesFinancials, vehicleAccess } from '../../utils/vehicle-access';
import { attributedDriver, memberView } from '../drivers/attribution';
import { assertOdometerInOrder } from '../expenses/repository';
import { expectedUpdatedAtSchema, type OdometerCheck } from '../expenses/validation';
import {
  authoredCoordinates,
  latE6Schema,
  lngE6Schema,
  PAIR_MESSAGE,
  POINT_KEYS,
  pairIsComplete,
  splitCoordinates,
  storedCoordinates,
} from '../location/point';
import { deleteStoredPhotoObjects, deleteWithPhotos } from '../photos/photo-service';
import { hasMileageTracking } from '../reminders/repository';
import { reminderTriggerService } from '../reminders/trigger-service';
import { authorizedOwner } from '../vehicles/authorized-owner';
import { type EntryEdit, ODOMETER_PHOTO_ENTITY, readingCheck, STALE_ENTRY } from './repository';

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

const entryLoads = new WeakMap<Context, Promise<OdometerEntry | null>>();

function storedEntry(c: Context): Promise<OdometerEntry | null> {
  let loading = entryLoads.get(c);
  if (!loading) {
    loading = repos().odometer.findById(c.req.param('id') ?? '');
    entryLoads.set(c, loading);
  }
  return loading;
}

async function existingEntry(c: Context): Promise<OdometerEntry> {
  const entry = await storedEntry(c);
  if (!entry) throw new NotFoundError('Odometer entry');
  return entry;
}

const fromEntry: ResourceOf = deferrable(
  async (c) => {
    const entry = await existingEntry(c);
    return vehicleEntry(entry.vehicleId, entry.userId, entry.createdBy);
  },
  () => 'mine'
);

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

    const { data, totalCount } = await repos().odometer.findByVehicleIdPaginated(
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

    const { data, totalCount } = await repos().odometer.getHistory(vehicleId, access.ownerId, {
      limit,
      offset,
      hideFinancials: !seesFinancials(access),
      includeExpenses: requestResolver(c).can('vehicle.expense.read', {
        kind: 'vehicle',
        vehicleId,
      }).allow,
    });

    const rows = data.map((row) => memberView(c, vehicleId, row));
    return c.json(buildPaginatedResponse(rows, totalCount, limit, offset));
  }
);

routes.get(
  '/entry/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromEntry),
  async (c) => {
    const entry = await existingEntry(c);
    await authorizedOwner(c, entry);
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
      (await repos().odometer.createIfClearlyInOrder(newEntry, check)) ??
      (await repos().odometer.createChecked(newEntry, inOrder(check)));
    const entry = replayFor(
      await create().catch(async (error: unknown) => {
        const replay = data.clientId && (await repos().odometer.findReplay(data.clientId, ownerId));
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

const MAX_EDIT_ATTEMPTS = 3;

type UpdateBody = z.infer<typeof updateSchema>;

async function entryEdit(
  c: Context,
  existing: OdometerEntry,
  data: UpdateBody
): Promise<EntryEdit> {
  const { timeZone, driverId: requested, expectedUpdatedAt: _expected, ...edits } = data;
  const { coordinates, rest: fields } = splitCoordinates(edits, POINT_KEYS);
  const actorId = c.get('user').id;
  const authored = authoredCoordinates(existing, actorId, coordinates);
  const rest = { ...fields, ...storedCoordinates(actorId, authored) };
  const driverId = await attributedDriver(c, existing.vehicleId, requested, existing.driverId);
  const changes = driverId === undefined ? rest : { ...rest, driverId };
  const odometer = changes.odometer ?? existing.odometer;
  const recordedAt = changes.recordedAt ?? existing.recordedAt;
  const dayOf = (at: Date) => zonedDayWindow(at, timeZone ?? 'UTC').dayStart.getTime();
  const moved = odometer !== existing.odometer || dayOf(recordedAt) !== dayOf(existing.recordedAt);
  const car = carAtCheck(c, existing.vehicleId)?.vehicle;
  const check = moved
    ? await readingCheck(existing.vehicleId, odometer, recordedAt, timeZone, existing.id, car)
    : null;
  return { changes, check };
}

async function saveEdit(
  c: Context,
  seen: OdometerEntry,
  ownerId: string,
  data: UpdateBody
): Promise<{ entry: OdometerEntry; recheck: boolean }> {
  const expected = data.expectedUpdatedAt;
  let current = seen;
  for (let attempt = 1; ; attempt++) {
    assertUnchanged(current, expected);
    const edit = await entryEdit(c, current, data);
    const fast = await repos().odometer.updateInOneStatement(current, ownerId, edit, {
      expected,
      recheck: hasMileageTracking(ownerId),
    });
    if (fast) return fast;
    const saved = await repos().odometer.updateLocked(current, ownerId, edit, expected);
    if (saved !== STALE_ENTRY) return { entry: saved, recheck: true };
    const fresh = await repos().odometer.findById(current.id);
    if (!fresh) throw new NotFoundError('Odometer entry');
    if (fresh.userId !== ownerId) throw carChangedHands();
    if (attempt === MAX_EDIT_ATTEMPTS) throw new OdometerChangedError(fresh.updatedAt);
    current = fresh;
  }
}

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateSchema),
  authorize(fromEntry),
  async (c) => {
    const data = c.req.valid('json');
    const existing = await existingEntry(c);
    const ownerId = await authorizedOwner(c, existing);
    const { entry: updated, recheck } = await saveEdit(c, existing, ownerId, data);

    if (recheck) {
      await reminderTriggerService.recheckMileageReminders(
        ownerId,
        updated.vehicleId,
        data.timeZone
      );
    }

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

    const existing = await existingEntry(c);
    const ownerId = await authorizedOwner(c, existing);
    assertUnchanged(existing, expectedUpdatedAt);

    const removed = await repos().odometer.deleteInOneStatement(
      existing,
      ownerId,
      expectedUpdatedAt
    );
    if (removed) {
      await deleteStoredPhotoObjects(removed.refs, ownerId, removed.providers);
    } else {
      await deleteWithPhotos(
        ownerId,
        async () => [{ entityType: ODOMETER_PHOTO_ENTITY, entityIds: [id] }],
        () => repos().odometer.deleteIfUnchanged(existing, ownerId, expectedUpdatedAt)
      );
    }

    return c.json({ success: true, message: 'Odometer reading deleted' });
  }
);

export { routes };
