import { and, asc, eq, getTableColumns, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelectFields, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { tripCheckins, tripDrafts, trips, userPreferences } from '../../db/schema';
import type { CheckinKind } from '../../db/types';
import { coarsenE6 } from '../location/point';

export interface CheckinPoint {
  recordedAt: Date;
  latE6: number;
  lngE6: number;
  accuracyM?: number;
  kind: CheckinKind;
  label?: string;
  note?: string;
  clientId?: string;
}

const PER_POINT = [
  'id',
  'recorded_at',
  'lat_exact',
  'lat_approx',
  'lat_city',
  'lng_exact',
  'lng_approx',
  'lng_city',
  'accuracy_m',
  'kind',
  'label',
  'note',
  'client_id',
] as const;

const PRECISIONS = ['exact', 'approx', 'city'] as const;

const fromPoint = (name: (typeof PER_POINT)[number]) => sql`v.${sql.identifier(name)}`;

const atPrecision = (axis: 'lat' | 'lng') =>
  sql`case ${userPreferences.locationPrecision} when 'approx' then ${fromPoint(`${axis}_approx`)} when 'city' then ${fromPoint(`${axis}_city`)} else ${fromPoint(`${axis}_exact`)} end`;

function pointRow(point: CheckinPoint): SQL {
  const fields = insertSelectFields(tripCheckins, {
    recordedAt: point.recordedAt,
    accuracyM: point.accuracyM ?? null,
    kind: point.kind,
    label: point.label ?? null,
    note: point.note ?? null,
    clientId: point.clientId ?? null,
  });
  const grid = (value: number) =>
    PRECISIONS.map((precision) => sql`cast(${coarsenE6(value, precision)} as integer)`);
  const row = [
    fields.id,
    fields.recordedAt,
    ...grid(point.latE6),
    ...grid(point.lngE6),
    fields.accuracyM,
    fields.kind,
    fields.label,
    fields.note,
    fields.clientId,
  ];
  return sql`(${sql.join(row as SQL[], sql`, `)})`;
}

function insertPoints(
  draftId: string,
  vehicleId: string,
  actorId: string,
  points: readonly CheckinPoint[]
) {
  const shared = insertSelectFields(tripCheckins, { vehicleId });
  const chosen: Record<string, SQL> = {
    id: fromPoint('id'),
    vehicleId: shared.vehicleId as SQL,
    userId: sql`${tripDrafts.userId}`,
    createdBy: sql`${tripDrafts.createdBy}`,
    tripId: sql`${tripDrafts.id}`,
    recordedAt: fromPoint('recorded_at'),
    latE6: atPrecision('lat'),
    lngE6: atPrecision('lng'),
    accuracyM: fromPoint('accuracy_m'),
    locPrecision: sql`${userPreferences.locationPrecision}`,
    kind: fromPoint('kind'),
    label: fromPoint('label'),
    note: fromPoint('note'),
    clientId: fromPoint('client_id'),
    createdAt: shared.createdAt as SQL,
  };
  const columns = Object.entries(getTableColumns(tripCheckins));
  const values = columns.map(([key]) => {
    const value = chosen[key];
    if (!value) throw new Error(`No check-in value for ${key}`);
    return value;
  });
  const draft = and(
    eq(tripDrafts.id, draftId),
    eq(tripDrafts.vehicleId, vehicleId),
    sql`coalesce(${tripDrafts.createdBy}, ${tripDrafts.userId}) = ${actorId}`
  );
  const prefs = and(eq(userPreferences.userId, actorId), eq(userPreferences.locationEnabled, true));
  const names = sql.join(
    PER_POINT.map((name) => sql.identifier(name)),
    sql`, `
  );
  return {
    rows: sql`v(${names}) as (values ${sql.join(points.map(pointRow), sql`, `)})`,
    insert: sql`insert into ${tripCheckins} (${sql.join(
      columns.map(([, column]) => sql.identifier(column.name)),
      sql`, `
    )}) select ${sql.join(values, sql`, `)} from v join ${tripDrafts} on ${draft} join ${userPreferences} on ${prefs} where ${tripDrafts.startedAt} <= ${fromPoint('recorded_at')} on conflict do nothing`,
  };
}

export async function addCheckins(
  db: AsyncHandle,
  draftId: string,
  vehicleId: string,
  actorId: string,
  points: readonly CheckinPoint[]
): Promise<CheckinResult> {
  const { rows, insert } = insertPoints(draftId, vehicleId, actorId, points);
  if (ACTIVE_DIALECT === 'pg') {
    const [row] = await rawAll<{ saved: unknown; starter: string | null; found: unknown }>(
      db,
      sql`with ${rows}, d as (select coalesce(${tripDrafts.createdBy}, ${tripDrafts.userId}) as starter from ${tripDrafts} where ${and(eq(tripDrafts.id, draftId), eq(tripDrafts.vehicleId, vehicleId))}), ins as (${insert} returning 1) select (select count(*) from ins) as saved, (select starter from d) as starter, (select count(*) from d) as found`
    );
    const saved = Number(row?.saved ?? 0);
    if (saved > 0) return { saved };
    if (Number(row?.found ?? 0) === 0) return { saved, draft: 'missing' };
    return { saved, draft: row?.starter === actorId ? 'started' : 'other' };
  }
  const saved = await rawAll<{ id: string }>(
    db,
    sql`with ${rows} ${insert} returning ${sql.identifier('id')}`
  );
  return { saved: saved.length };
}

export interface CheckinResult {
  saved: number;
  draft?: 'missing' | 'started' | 'other';
}

export interface SavedCheckin {
  id: string;
  recordedAt: Date;
  latE6: number;
  lngE6: number;
  accuracyM: number | null;
  locPrecision: string;
  kind: CheckinKind;
  label: string | null;
  note: string | null;
}

export interface TripRoute {
  userId: string;
  createdBy: string | null;
  points: SavedCheckin[];
}

export async function savedCheckins(
  db: AsyncHandle,
  tripId: string,
  vehicleId: string
): Promise<TripRoute | null> {
  const rows = await db
    .select({
      userId: trips.userId,
      createdBy: trips.createdBy,
      id: tripCheckins.id,
      recordedAt: tripCheckins.recordedAt,
      latE6: tripCheckins.latE6,
      lngE6: tripCheckins.lngE6,
      accuracyM: tripCheckins.accuracyM,
      locPrecision: tripCheckins.locPrecision,
      kind: tripCheckins.kind,
      label: tripCheckins.label,
      note: tripCheckins.note,
    })
    .from(trips)
    .leftJoin(
      tripCheckins,
      and(eq(tripCheckins.tripId, trips.id), eq(tripCheckins.vehicleId, trips.vehicleId))
    )
    .where(and(eq(trips.id, tripId), eq(trips.vehicleId, vehicleId)))
    .orderBy(asc(tripCheckins.recordedAt), asc(tripCheckins.id));
  const [first] = rows;
  if (!first) return null;
  const points = rows.flatMap(({ userId: _u, createdBy: _c, ...point }) =>
    point.id === null ? [] : [point as SavedCheckin]
  );
  return { userId: first.userId, createdBy: first.createdBy, points };
}

export function startedDraft(draft: { userId: string; createdBy: string | null }, actorId: string) {
  return (draft.createdBy ?? draft.userId) === actorId;
}
