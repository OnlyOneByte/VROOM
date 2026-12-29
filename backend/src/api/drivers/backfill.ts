import { and, type Column, desc, eq, isNull, or, type SQL, sql, type Table } from 'drizzle-orm';
import { jsonAggregate, jsonTuple, rawAll } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  type BackfilledEntry,
  driverBackfills,
  expenses,
  odometerEntries,
  trips,
  vehicleDrivers,
  vehicles,
} from '../../db/schema';
import { NotFoundError } from '../../errors';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import { nextUpdatedAtFor } from '../expenses/updated-at';
import { carShareEnabled, type DriverView, listDrivers } from './repository';
import {
  carColumn,
  type DriverRecord,
  driversInOrder,
  driversOf,
  fromDriver,
  listOf,
  msOf,
  type Tuple,
} from './stats';

export type BackfillRequest =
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

const RECENT_BATCHES = 5;

function visibleExpenses(hideFinancials: boolean) {
  return hideFinancials ? hiddenFinancialsScope() : undefined;
}

const unattributedTrips = (vehicleId: string) =>
  and(eq(trips.vehicleId, vehicleId), isNull(trips.driverId));

const unattributedReadings = (vehicleId: string) =>
  and(eq(odometerEntries.vehicleId, vehicleId), isNull(odometerEntries.driverId));

const unattributedExpenses = (vehicleId: string, hideFinancials: boolean) =>
  and(
    eq(expenses.vehicleId, vehicleId),
    isNull(expenses.paidByDriverId),
    visibleExpenses(hideFinancials)
  );

async function unattributed(
  db: AppDb,
  vehicleId: string,
  hideFinancials: boolean
): Promise<Candidate[]> {
  const tripRows = await db
    .select({ id: trips.id, createdBy: trips.createdBy, at: trips.tripDate })
    .from(trips)
    .where(unattributedTrips(vehicleId));
  const readingRows = await db
    .select({
      id: odometerEntries.id,
      createdBy: odometerEntries.createdBy,
      at: odometerEntries.recordedAt,
    })
    .from(odometerEntries)
    .where(unattributedReadings(vehicleId));
  const expenseRows = await db
    .select({
      id: expenses.id,
      createdBy: expenses.createdBy,
      at: expenses.date,
      createdByDeletedAt: expenses.createdByDeletedAt,
    })
    .from(expenses)
    .where(unattributedExpenses(vehicleId, hideFinancials));
  return [
    ...tripRows.map((r) => ({ ...r, kind: 'trip' as const })),
    ...readingRows.map((r) => ({ ...r, kind: 'reading' as const })),
    ...expenseRows.map((r) => ({ ...r, kind: 'expense' as const })),
  ];
}

function driversByMember(rows: readonly { id: string; userId: string | null }[]) {
  return new Map(rows.flatMap((r) => (r.userId ? [[r.userId, r.id] as const] : [])));
}

async function memberDrivers(db: AppDb, vehicleId: string) {
  const rows = await db
    .select({ id: vehicleDrivers.id, userId: vehicleDrivers.userId })
    .from(vehicleDrivers)
    .where(eq(vehicleDrivers.vehicleId, vehicleId));
  return driversByMember(rows);
}

function inRange(
  candidates: readonly Candidate[],
  request: Extract<BackfillRequest, { mode: 'range' }>
): BackfilledEntry[] {
  return candidates
    .filter((c) => c.at.getTime() >= request.from && c.at.getTime() <= request.to)
    .map((c) => ({ kind: c.kind, id: c.id, driverId: request.driverId }));
}

function byWhoLogged(
  candidates: readonly Candidate[],
  owner: string | null | undefined,
  byUser: ReadonlyMap<string, string>
): BackfilledEntry[] {
  return candidates.flatMap((c) => {
    if (c.createdByDeletedAt) return [];
    const driverId = byUser.get(c.createdBy ?? owner ?? '');
    return driverId ? [{ kind: c.kind, id: c.id, driverId }] : [];
  });
}

export async function planBackfill(
  db: AppDb,
  vehicleId: string,
  request: BackfillRequest,
  hideFinancials: boolean
): Promise<BackfilledEntry[]> {
  const candidates = await unattributed(db, vehicleId, hideFinancials);
  if (request.mode === 'range') return inRange(candidates, request);
  const ownerRow = await db
    .select({ userId: vehicles.userId })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  return byWhoLogged(candidates, ownerRow?.userId, await memberDrivers(db, vehicleId));
}

function summaryOf(entries: readonly BackfilledEntry[], drivers: readonly DriverView[]) {
  const names = new Map(drivers.map((d) => [d.id, d.name]));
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

export async function summarize(db: AppDb, vehicleId: string, entries: BackfilledEntry[]) {
  return summaryOf(entries, await listDrivers(db, vehicleId));
}

interface BackfillPreviewData {
  carShareEnabled: boolean;
  ownerId: string | null;
  drivers: DriverView[];
  candidates: Candidate[];
}

interface PreviewRow {
  owner_id: string | null;
  share_enabled: unknown;
  drivers: unknown;
  trips: unknown;
  readings: unknown;
  expenses: unknown;
}

function aggregated(columns: Column[], from: Table, where: SQL | undefined): SQL {
  return sql`(select ${jsonAggregate(jsonTuple(columns))} from ${from} where ${where})`;
}

const sharingOn = (vehicleId: string) =>
  sql`exists (select 1 from ${vehicles} where ${and(eq(vehicles.id, vehicleId), eq(vehicles.carShareEnabled, true))})`;

const activeDriver = (vehicleId: string, driverId: string) =>
  sql`exists (select 1 from ${vehicleDrivers} where ${and(
    eq(vehicleDrivers.id, driverId),
    eq(vehicleDrivers.vehicleId, vehicleId),
    isNull(vehicleDrivers.archivedAt)
  )})`;

function previewGate(vehicleId: string, rangeDriverId: string | null): SQL | undefined {
  return and(
    sharingOn(vehicleId),
    rangeDriverId === null ? undefined : activeDriver(vehicleId, rangeDriverId)
  );
}

function previewStatement(
  vehicleId: string,
  hideFinancials: boolean,
  rangeDriverId: string | null
): SQL {
  const gate = previewGate(vehicleId, rangeDriverId);
  const tripRows = aggregated(
    [trips.id, trips.createdBy, trips.tripDate],
    trips,
    and(unattributedTrips(vehicleId), gate)
  );
  const readingRows = aggregated(
    [odometerEntries.id, odometerEntries.createdBy, odometerEntries.recordedAt],
    odometerEntries,
    and(unattributedReadings(vehicleId), gate)
  );
  const expenseRows = aggregated(
    [expenses.id, expenses.createdBy, expenses.date, expenses.createdByDeletedAt],
    expenses,
    and(unattributedExpenses(vehicleId, hideFinancials), gate)
  );
  return sql`select ${driversInOrder(vehicleId)} as drivers,
    ${tripRows} as trips, ${readingRows} as readings, ${expenseRows} as expenses,
    ${carColumn(vehicleId, vehicles.userId)} as owner_id,
    ${carColumn(vehicleId, vehicles.carShareEnabled)} as share_enabled`;
}

function candidatesOf(kind: Kind, at: Column, rows: Tuple[]): Candidate[] {
  return rows.map(([id, createdBy, seconds, deletedAt]) => ({
    kind,
    id: String(id),
    createdBy: createdBy === null || createdBy === undefined ? null : String(createdBy),
    at: new Date(msOf(at, seconds)),
    createdByDeletedAt:
      deletedAt === null || deletedAt === undefined
        ? null
        : new Date(msOf(expenses.createdByDeletedAt, deletedAt)),
  }));
}

export async function loadBackfillPreview(
  db: AppDb,
  vehicleId: string,
  hideFinancials: boolean,
  rangeDriverId: string | null
): Promise<BackfillPreviewData> {
  const [row] = await rawAll<PreviewRow>(
    db,
    previewStatement(vehicleId, hideFinancials, rangeDriverId)
  );
  return {
    carShareEnabled: fromDriver(vehicles.carShareEnabled, row?.share_enabled) === true,
    ownerId: row?.owner_id ?? null,
    drivers: driversOf(vehicleId, listOf<DriverRecord>(row?.drivers)),
    candidates: [
      ...candidatesOf('trip', trips.tripDate, listOf<Tuple>(row?.trips)),
      ...candidatesOf('reading', odometerEntries.recordedAt, listOf<Tuple>(row?.readings)),
      ...candidatesOf('expense', expenses.date, listOf<Tuple>(row?.expenses)),
    ],
  };
}

export function previewOf(data: BackfillPreviewData, request: BackfillRequest) {
  const planned =
    request.mode === 'range'
      ? inRange(data.candidates, request)
      : byWhoLogged(data.candidates, data.ownerId, driversByMember(data.drivers));
  return summaryOf(planned, data.drivers);
}

async function setDriver(
  tx: AppHandle,
  vehicleId: string,
  entry: BackfilledEntry,
  from: string | null,
  to: string | null,
  hideFinancials: boolean,
  skipFormerMembers = false
): Promise<boolean> {
  const match = (column: Column) => (from === null ? isNull(column) : eq(column, from));
  if (entry.kind === 'trip') {
    const rows = await tx
      .update(trips)
      .set({ driverId: to })
      .where(and(eq(trips.id, entry.id), eq(trips.vehicleId, vehicleId), match(trips.driverId)))
      .returning({ id: trips.id });
    return rows.length > 0;
  }
  if (entry.kind === 'reading') {
    const rows = await tx
      .update(odometerEntries)
      .set({ driverId: to })
      .where(
        and(
          eq(odometerEntries.id, entry.id),
          eq(odometerEntries.vehicleId, vehicleId),
          match(odometerEntries.driverId)
        )
      )
      .returning({ id: odometerEntries.id });
    return rows.length > 0;
  }
  const target = and(
    eq(expenses.id, entry.id),
    eq(expenses.vehicleId, vehicleId),
    match(expenses.paidByDriverId),
    visibleExpenses(hideFinancials),
    skipFormerMembers ? isNull(expenses.createdByDeletedAt) : undefined
  );
  const current = await tx
    .select({ groupId: expenses.groupId, userId: expenses.userId })
    .from(expenses)
    .where(target)
    .then(firstRow);
  if (!current) return false;
  const versionScope = current.groupId
    ? or(target, and(eq(expenses.groupId, current.groupId), eq(expenses.userId, current.userId)))
    : target;
  const rows = await tx
    .update(expenses)
    .set({ paidByDriverId: to, updatedAt: await nextUpdatedAtFor(tx, versionScope) })
    .where(target)
    .returning({ id: expenses.id });
  return rows.length > 0;
}

async function requireCarShareIn(tx: AppHandle, vehicleId: string): Promise<void> {
  if (!(await carShareEnabled(tx, vehicleId))) throw new NotFoundError('Car sharing');
}

async function driverIds(tx: AppHandle, vehicleId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ id: vehicleDrivers.id })
    .from(vehicleDrivers)
    .where(eq(vehicleDrivers.vehicleId, vehicleId));
  return new Set(rows.map((row) => row.id));
}

export function applyBackfill(
  asyncDb: AppDb,
  vehicleId: string,
  mode: BackfillRequest['mode'],
  planned: BackfilledEntry[],
  userId: string,
  hideFinancials: boolean
): Promise<{ batchId: string | null; entries: BackfilledEntry[] }> {
  return asyncDb.transaction(async (tx) => {
    await requireCarShareIn(tx, vehicleId);
    const drivers = await driverIds(tx, vehicleId);
    const applied: BackfilledEntry[] = [];
    for (const entry of planned.filter((e) => drivers.has(e.driverId))) {
      if (
        await setDriver(
          tx,
          vehicleId,
          entry,
          null,
          entry.driverId,
          hideFinancials,
          mode === 'logged'
        )
      )
        applied.push(entry);
    }
    if (applied.length === 0) return { batchId: null, entries: applied };
    const [batch] = await tx
      .insert(driverBackfills)
      .values({ vehicleId, mode, entries: applied, createdBy: userId })
      .returning({ id: driverBackfills.id });
    if (!batch) throw new Error('Backfill insert returned no row');
    return { batchId: batch.id, entries: applied };
  });
}

async function stillPaidBy(tx: AppHandle, entry: BackfilledEntry): Promise<boolean> {
  const row = await tx
    .select({ payer: expenses.paidByDriverId })
    .from(expenses)
    .where(eq(expenses.id, entry.id))
    .then(firstRow);
  return row?.payer === entry.driverId;
}

export function undoBackfill(
  asyncDb: AppDb,
  vehicleId: string,
  batchId: string,
  hideFinancials: boolean
): Promise<number> {
  return asyncDb.transaction(async (tx) => {
    await requireCarShareIn(tx, vehicleId);
    const batch = await tx
      .select()
      .from(driverBackfills)
      .where(and(eq(driverBackfills.id, batchId), eq(driverBackfills.vehicleId, vehicleId)))
      .then(firstRow);
    if (!batch || batch.undoneAt) throw new NotFoundError('Backfill');
    const kept: BackfilledEntry[] = [];
    let reverted = 0;
    for (const entry of batch.entries) {
      if (await setDriver(tx, vehicleId, entry, entry.driverId, null, hideFinancials)) reverted++;
      else if (hideFinancials && entry.kind === 'expense' && (await stillPaidBy(tx, entry)))
        kept.push(entry);
    }
    await tx
      .update(driverBackfills)
      .set(kept.length > 0 ? { entries: kept } : { undoneAt: new Date() })
      .where(eq(driverBackfills.id, batchId));
    return reverted;
  });
}

export async function recentBackfills(db: AppDb, vehicleId: string) {
  const batches = await db
    .select()
    .from(driverBackfills)
    .where(and(eq(driverBackfills.vehicleId, vehicleId), isNull(driverBackfills.undoneAt)))
    .orderBy(desc(driverBackfills.createdAt))
    .limit(RECENT_BATCHES);
  return batches.map((batch) => ({
    id: batch.id,
    mode: batch.mode,
    createdAt: batch.createdAt,
    total: batch.entries.length,
  }));
}
