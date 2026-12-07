import { and, eq, isNotNull, lt, type SQL, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { tripCheckins, tripDrafts, trips, userPreferences } from '../../db/schema';

export const DEFAULT_RETENTION_DAYS = 90;
export const ABANDONED_TRIP_DAYS = 30;
export const RETENTION_CHOICES = [30, 90, 365] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

const author = () => sql`coalesce(${tripCheckins.createdBy}, ${tripCheckins.userId})`;

function keptFor(days: number): SQL {
  const prefs = sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${author()}`;
  const chosen = sql`exists (${prefs} and ${userPreferences.locationRetentionDays} = ${days})`;
  return days === DEFAULT_RETENTION_DAYS ? sql`(not exists (${prefs}) or ${chosen})` : chosen;
}

function savedBefore(cutoff: Date): SQL {
  return sql`exists (select 1 from ${trips} where ${and(eq(trips.id, tripCheckins.tripId), lt(trips.createdAt, cutoff))})`;
}

const orphaned = () =>
  sql`not exists (select 1 from ${trips} where ${eq(trips.id, tripCheckins.tripId)}) and not exists (select 1 from ${tripDrafts} where ${eq(tripDrafts.id, tripCheckins.tripId)})`;

export interface PurgedTripLocations {
  checkins: number;
  abandonedTrips: number;
}

export async function purgeExpiredTripLocations(
  now: Date = new Date(),
  db: AsyncAppDatabase = appContext().asyncDb
): Promise<PurgedTripLocations> {
  const chosen = await db
    .selectDistinct({ days: userPreferences.locationRetentionDays })
    .from(userPreferences)
    .where(isNotNull(userPreferences.locationRetentionDays));
  const periods = new Set([DEFAULT_RETENTION_DAYS, ...chosen.map((row) => row.days as number)]);
  let checkins = 0;
  for (const days of periods) {
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    const gone = await db
      .delete(tripCheckins)
      .where(and(keptFor(days), savedBefore(cutoff)))
      .returning({ id: tripCheckins.id });
    checkins += gone.length;
  }

  const abandonedBefore = new Date(now.getTime() - ABANDONED_TRIP_DAYS * DAY_MS);
  const leftRunning = await db
    .delete(tripCheckins)
    .where(
      sql`${tripCheckins.tripId} in (select ${tripDrafts.id} from ${tripDrafts} where ${lt(tripDrafts.createdAt, abandonedBefore)})`
    )
    .returning({ id: tripCheckins.id });
  checkins += leftRunning.length;
  const abandoned = await db
    .delete(tripDrafts)
    .where(lt(tripDrafts.createdAt, abandonedBefore))
    .returning({ id: tripDrafts.id });
  const strays = await db
    .delete(tripCheckins)
    .where(and(orphaned(), lt(tripCheckins.createdAt, new Date(now.getTime() - DAY_MS))))
    .returning({ id: tripCheckins.id });
  return { checkins: checkins + strays.length, abandonedTrips: abandoned.length };
}
