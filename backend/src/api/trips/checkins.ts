import { and, eq, getTableColumns, lte, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelectFields, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { tripCheckins, tripDrafts, userPreferences } from '../../db/schema';
import type { CheckinKind } from '../../db/types';
import { storedCoordinates } from '../location/point';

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

function pointSelect(
  draftId: string,
  vehicleId: string,
  actorId: string,
  point: CheckinPoint
): SQL {
  const values = insertSelectFields(tripCheckins, {
    vehicleId,
    userId: sql`${tripDrafts.userId}`,
    createdBy: sql`${tripDrafts.createdBy}`,
    tripId: sql`${tripDrafts.id}`,
    recordedAt: point.recordedAt,
    accuracyM: point.accuracyM ?? null,
    kind: point.kind,
    label: point.label ?? null,
    note: point.note ?? null,
    clientId: point.clientId ?? null,
    ...storedCoordinates(actorId, { latE6: point.latE6, lngE6: point.lngE6 }),
  });
  const locationOn = sql`exists (select 1 from ${userPreferences} where ${and(eq(userPreferences.userId, actorId), eq(userPreferences.locationEnabled, true))})`;
  const gate = and(
    eq(tripDrafts.id, draftId),
    eq(tripDrafts.vehicleId, vehicleId),
    sql`coalesce(${tripDrafts.createdBy}, ${tripDrafts.userId}) = ${actorId}`,
    lte(tripDrafts.startedAt, point.recordedAt),
    locationOn
  );
  return sql`select ${sql.join(Object.values(values), sql`, `)} from ${tripDrafts} where ${gate}`;
}

export async function addCheckins(
  db: AsyncHandle,
  draftId: string,
  vehicleId: string,
  actorId: string,
  points: readonly CheckinPoint[]
): Promise<CheckinResult> {
  const columns = Object.values(getTableColumns(tripCheckins)).map((column) =>
    sql.identifier(column.name)
  );
  const selects = points.map((point) => pointSelect(draftId, vehicleId, actorId, point));
  const insert = sql`insert into ${tripCheckins} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)} on conflict do nothing`;
  if (ACTIVE_DIALECT === 'pg') {
    const [row] = await rawAll<{ saved: unknown; starter: string | null; found: unknown }>(
      db,
      sql`with d as (select coalesce(${tripDrafts.createdBy}, ${tripDrafts.userId}) as starter from ${tripDrafts} where ${and(eq(tripDrafts.id, draftId), eq(tripDrafts.vehicleId, vehicleId))}), ins as (${insert} returning 1) select (select count(*) from ins) as saved, (select starter from d) as starter, (select count(*) from d) as found`
    );
    const saved = Number(row?.saved ?? 0);
    if (saved > 0) return { saved };
    if (Number(row?.found ?? 0) === 0) return { saved, draft: 'missing' };
    return { saved, draft: row?.starter === actorId ? 'started' : 'other' };
  }
  const rows = await rawAll<{ id: string }>(db, sql`${insert} returning ${sql.identifier('id')}`);
  return { saved: rows.length };
}

export interface CheckinResult {
  saved: number;
  draft?: 'missing' | 'started' | 'other';
}

export function startedDraft(draft: { userId: string; createdBy: string | null }, actorId: string) {
  return (draft.createdBy ?? draft.userId) === actorId;
}
