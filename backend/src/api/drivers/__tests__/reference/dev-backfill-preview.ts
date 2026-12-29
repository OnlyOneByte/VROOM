import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../../../app-context';
import { firstRow } from '../../../../db/first-row';
import type { AppDb } from '../../../../db/handle';
import {
  type BackfilledEntry,
  expenses,
  odometerEntries,
  trips,
  vehicleDrivers,
  vehicles,
} from '../../../../db/schema';
import { NotFoundError, ValidationError } from '../../../../errors';
import { changeTracker, requireAuth } from '../../../../middleware';
import { authorize, vehicleParam } from '../../../../permissions/authorize';
import { zValidator } from '../../../../utils/validation';
import {
  hiddenFinancialsScope,
  seesFinancials,
  vehicleAccess,
} from '../../../../utils/vehicle-access';
import { listDrivers } from './dev-drivers-repository';

export const DEV_BACKFILL_PREVIEW_SHA = '532e0365183596cc1399daf0c90d701d9953b88b';

type BackfillRequest =
  | { mode: 'logged' }
  | { mode: 'range'; driverId: string; from: number; to: number };

type Kind = BackfilledEntry['kind'];

interface Candidate {
  kind: Kind;
  id: string;
  createdBy: string | null;
  at: Date;
  createdByDeletedAt?: Date | null;
}

function visibleExpenses(hideFinancials: boolean) {
  return hideFinancials ? hiddenFinancialsScope() : undefined;
}

async function unattributed(
  db: AppDb,
  vehicleId: string,
  hideFinancials: boolean
): Promise<Candidate[]> {
  const tripRows = await db
    .select({ id: trips.id, createdBy: trips.createdBy, at: trips.tripDate })
    .from(trips)
    .where(and(eq(trips.vehicleId, vehicleId), isNull(trips.driverId)));
  const readingRows = await db
    .select({
      id: odometerEntries.id,
      createdBy: odometerEntries.createdBy,
      at: odometerEntries.recordedAt,
    })
    .from(odometerEntries)
    .where(and(eq(odometerEntries.vehicleId, vehicleId), isNull(odometerEntries.driverId)));
  const expenseRows = await db
    .select({
      id: expenses.id,
      createdBy: expenses.createdBy,
      at: expenses.date,
      createdByDeletedAt: expenses.createdByDeletedAt,
    })
    .from(expenses)
    .where(
      and(
        eq(expenses.vehicleId, vehicleId),
        isNull(expenses.paidByDriverId),
        visibleExpenses(hideFinancials)
      )
    );
  return [
    ...tripRows.map((r) => ({ ...r, kind: 'trip' as const })),
    ...readingRows.map((r) => ({ ...r, kind: 'reading' as const })),
    ...expenseRows.map((r) => ({ ...r, kind: 'expense' as const })),
  ];
}

async function memberDrivers(db: AppDb, vehicleId: string) {
  const rows = await db
    .select({ id: vehicleDrivers.id, userId: vehicleDrivers.userId })
    .from(vehicleDrivers)
    .where(eq(vehicleDrivers.vehicleId, vehicleId));
  return new Map(rows.flatMap((r) => (r.userId ? [[r.userId, r.id] as const] : [])));
}

async function planBackfill(
  db: AppDb,
  vehicleId: string,
  request: BackfillRequest,
  hideFinancials: boolean
): Promise<BackfilledEntry[]> {
  const candidates = await unattributed(db, vehicleId, hideFinancials);
  if (request.mode === 'range') {
    return candidates
      .filter((c) => c.at.getTime() >= request.from && c.at.getTime() <= request.to)
      .map((c) => ({ kind: c.kind, id: c.id, driverId: request.driverId }));
  }
  const ownerRow = await db
    .select({ userId: vehicles.userId })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  const owner = ownerRow?.userId;
  const byUser = await memberDrivers(db, vehicleId);
  return candidates.flatMap((c) => {
    if (c.createdByDeletedAt) return [];
    const driverId = byUser.get(c.createdBy ?? owner ?? '');
    return driverId ? [{ kind: c.kind, id: c.id, driverId }] : [];
  });
}

async function summarize(db: AppDb, vehicleId: string, entries: BackfilledEntry[]) {
  const names = new Map((await listDrivers(db, vehicleId)).map((d) => [d.id, d.name]));
  const count = (kind: Kind) => entries.filter((e) => e.kind === kind).length;
  const perDriver = new Map<string, number>();
  for (const entry of entries)
    perDriver.set(entry.driverId, (perDriver.get(entry.driverId) ?? 0) + 1);
  return {
    total: entries.length,
    trips: count('trip'),
    readings: count('reading'),
    expenses: count('expense'),
    byDriver: [...perDriver].map(([driverId, n]) => ({
      driverId,
      name: names.get(driverId) ?? 'Driver',
      count: n,
    })),
  };
}

const vehicleIdParam = z.object({ vehicleId: z.string().min(1).max(64) });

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
      error: 'The range must start before it ends',
      path: ['from'],
    }),
]);

async function requireCarShare(vehicleId: string): Promise<void> {
  const car = await repos().vehicles.findById(vehicleId);
  if (!car?.carShareEnabled) throw new NotFoundError('Car sharing');
}

async function findDriver(db: AppDb, vehicleId: string, driverId: string) {
  const row = await db
    .select()
    .from(vehicleDrivers)
    .where(and(eq(vehicleDrivers.id, driverId), eq(vehicleDrivers.vehicleId, vehicleId)))
    .then(firstRow);
  return row ?? null;
}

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

export const devBackfillPreviewRoutes = new Hono();
devBackfillPreviewRoutes.use('*', requireAuth);
devBackfillPreviewRoutes.use('*', changeTracker);

devBackfillPreviewRoutes.post(
  '/backfill/preview',
  zValidator('param', vehicleIdParam),
  zValidator('json', backfillSchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    await requireCarShare(vehicleId);
    const { asyncDb } = appContext();
    const hide = !seesFinancials(await vehicleAccess(c, vehicleId));
    const request = await backfillRequest(vehicleId, c.req.valid('json'));
    const planned = await planBackfill(asyncDb, vehicleId, request, hide);
    return c.json({ success: true, data: await summarize(asyncDb, vehicleId, planned) });
  }
);
