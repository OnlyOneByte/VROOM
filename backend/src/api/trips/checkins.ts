import { and, eq, getTableColumns, lte, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelectFields, rawAll } from '../../db/dialect';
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
): Promise<number> {
  const columns = Object.values(getTableColumns(tripCheckins)).map((column) =>
    sql.identifier(column.name)
  );
  const selects = points.map((point) => pointSelect(draftId, vehicleId, actorId, point));
  const rows = await rawAll<{ id: string }>(
    db,
    sql`insert into ${tripCheckins} (${sql.join(columns, sql`, `)}) ${sql.join(selects, sql` union all `)} on conflict do nothing returning ${sql.identifier('id')}`
  );
  return rows.length;
}

export function startedDraft(draft: { userId: string; createdBy: string | null }, actorId: string) {
  return (draft.createdBy ?? draft.userId) === actorId;
}
