import { and, eq, gte, isNotNull, lt, ne, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import { lockVehicles } from '../../db/row-locks';
import { expenses, odometerEntries } from '../../db/schema';
import { ValidationError } from '../../errors';
import { maxOf, minOf } from '../../utils/calculations';
import { type CodedMessage, codedMessage } from '../../utils/coded-messages';
import { zonedDayWindow } from '../../utils/time-zone';
import type { OdometerCheck, OdometerNeighbours } from './validation';

const NEIGHBOUR_SPAN_SECONDS = 72 * 60 * 60;

interface ReadingSource {
  table: typeof expenses | typeof odometerEntries;
  at: SQLWrapper;
  value: SQLWrapper;
  base: SQL | undefined;
}

function readingSources(vehicleId: string, excludeId?: string): ReadingSource[] {
  return [
    {
      table: expenses,
      at: expenses.date,
      value: expenses.mileage,
      base: and(
        eq(expenses.vehicleId, vehicleId),
        isNotNull(expenses.mileage),
        excludeId ? ne(expenses.id, excludeId) : undefined
      ),
    },
    {
      table: odometerEntries,
      at: odometerEntries.recordedAt,
      value: odometerEntries.odometer,
      base: and(
        eq(odometerEntries.vehicleId, vehicleId),
        excludeId ? ne(odometerEntries.id, excludeId) : undefined
      ),
    },
  ];
}

function readingsNear(source: ReadingSource, side: 'before' | 'after', edge: Date): SQL {
  const { table, at, value, base } = source;
  const onSide = side === 'before' ? lt(at as never, edge) : gte(at as never, edge);
  const nearest = sql`(select ${sql.raw(side === 'before' ? 'max' : 'min')}(${at}) from ${table} where ${and(base, onSide)})`;
  const within =
    side === 'before'
      ? sql`${at} >= ${nearest} - ${sql.raw(String(NEIGHBOUR_SPAN_SECONDS))}`
      : sql`${at} < ${nearest} + ${sql.raw(String(NEIGHBOUR_SPAN_SECONDS))}`;
  return sql`select ${sql.raw(`'${side}'`)} as side, ${at} as at, ${value} as value from ${table} where ${and(base, onSide, within)}`;
}

type NearbyReading = { side: 'before' | 'after'; at: number; value: number };

function nearbyReadingsQuery(
  check: Pick<OdometerCheck, 'vehicleId' | 'date' | 'timeZone' | 'excludeId'>
): SQL {
  const day = zonedDayWindow(check.date, check.timeZone);
  const parts = readingSources(check.vehicleId, check.excludeId).flatMap((source) => [
    readingsNear(source, 'before', day.dayStart),
    readingsNear(source, 'after', day.nextDay),
  ]);
  return sql.join(parts, sql` union all `);
}

export function clearlyInOrder(check: OdometerCheck): SQL {
  return sql`not exists (select 1 from (${nearbyReadingsQuery(check)}) nearby where (nearby.side = 'before' and nearby.value >= ${check.mileage}) or (nearby.side = 'after' and nearby.value <= ${check.mileage}))`;
}

export function belowInitialMileage(check: OdometerCheck): boolean {
  return Boolean(check.initialMileage && check.mileage < check.initialMileage);
}

async function nearbyReadings(tx: AppHandle, check: OdometerCheck): Promise<NearbyReading[]> {
  const rows = await rawAll<{ side: 'before' | 'after'; at: unknown; value: unknown }>(
    tx,
    nearbyReadingsQuery(check)
  );
  return rows.map((row) => ({
    side: row.side,
    at: Number(row.at) * 1000,
    value: Number(row.value),
  }));
}

async function odometerNeighbours(
  tx: AppHandle,
  check: OdometerCheck
): Promise<OdometerNeighbours> {
  const day = zonedDayWindow(check.date, check.timeZone);
  const rows = await nearbyReadings(tx, check);
  const earlier = rows.filter((row) => row.side === 'before');
  const later = rows.filter((row) => row.side === 'after');
  const earlierDay = earlier.length
    ? zonedDayWindow(new Date(maxOf(earlier.map((row) => row.at))), check.timeZone)
    : null;
  const laterDay = later.length
    ? zonedDayWindow(new Date(minOf(later.map((row) => row.at))), check.timeZone)
    : null;
  const inEarlierDay = earlier.filter(
    (row) =>
      earlierDay && row.at >= earlierDay.dayStart.getTime() && row.at < day.dayStart.getTime()
  );
  const inLaterDay = later.filter(
    (row) => laterDay && row.at >= day.nextDay.getTime() && row.at < laterDay.nextDay.getTime()
  );
  return {
    before: inEarlierDay.length ? maxOf(inEarlierDay.map((row) => row.value)) : null,
    after: inLaterDay.length ? minOf(inLaterDay.map((row) => row.value)) : null,
  };
}

export async function assertOdometerInOrder(
  tx: AppHandle,
  check: OdometerCheck | null
): Promise<void> {
  if (!check) return;
  await lockVehicles(tx, [check.vehicleId]);
  await assertOdometerInOrderLocked(tx, check);
}

export async function assertOdometerInOrderLocked(
  tx: AppHandle,
  check: OdometerCheck | null
): Promise<void> {
  if (!check) return;
  const neighbours = await odometerNeighbours(tx, check);
  const error = odometerOrderError(check.mileage, neighbours, check.initialMileage);
  if (error) {
    throw new ValidationError(error.message, {
      messageCode: error.messageCode,
      values: error.values,
    });
  }
}

export function odometerOrderError(
  mileage: number,
  { before, after }: OdometerNeighbours,
  initialMileage?: number | null
): CodedMessage | null {
  if (initialMileage && mileage < initialMileage) {
    return codedMessage('MILEAGE_BELOW_INITIAL');
  }
  if (before != null && mileage <= before) {
    return codedMessage('MILEAGE_NOT_AFTER_EARLIER', { before });
  }
  if (after != null && mileage >= after) {
    return codedMessage('MILEAGE_NOT_BEFORE_LATER', { after });
  }
  return null;
}
