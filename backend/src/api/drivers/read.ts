import { and, type Column, eq, gte, inArray, isNotNull, lte, type SQL, sql } from 'drizzle-orm';
import { rawAll, typed } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import { expenses, odometerEntries, trips, users, vehicleDrivers } from '../../db/schema';
import type { OdometerPoint, Period, TripSpan } from './distance';
import type { DriverView } from './repository';

export const DRIVER_RUNNING_CATEGORIES = ['fuel', 'maintenance', 'misc'] as const;

export const GROUP_CATEGORIES = {
  running: DRIVER_RUNNING_CATEGORIES,
  ownership: ['financial', 'regulatory'],
} as const;

export interface SpendRow {
  category: string;
  cents: number;
  volume: number | null;
  fuelType: string | null;
  payer: string | null;
  sourceType: string | null;
}

export interface DriverData {
  points: OdometerPoint[];
  spans: TripSpan[];
  spending: SpendRow[];
  drivers: DriverView[];
}

type Cells = readonly (readonly [string, Column])[];

const BLOCKS = {
  reading: [
    ['id', odometerEntries.id],
    ['createdAt', odometerEntries.createdAt],
    ['odometer', odometerEntries.odometer],
    ['at', odometerEntries.recordedAt],
    ['driverId', odometerEntries.driverId],
  ],
  fillUp: [
    ['id', expenses.id],
    ['createdAt', expenses.createdAt],
    ['odometer', expenses.mileage],
    ['at', expenses.date],
    ['driverId', expenses.paidByDriverId],
  ],
  trip: [
    ['start', trips.startOdometer],
    ['end', trips.endOdometer],
    ['at', trips.tripDate],
    ['driverId', trips.driverId],
  ],
  spend: [
    ['id', expenses.id],
    ['createdAt', expenses.createdAt],
    ['date', expenses.date],
    ['category', expenses.category],
    ['cents', expenses.expenseAmount],
    ['volume', expenses.volume],
    ['fuelType', expenses.fuelType],
    ['payer', expenses.paidByDriverId],
    ['sourceType', expenses.sourceType],
  ],
  driver: [
    ['id', vehicleDrivers.id],
    ['vehicleId', vehicleDrivers.vehicleId],
    ['userId', vehicleDrivers.userId],
    ['name', vehicleDrivers.name],
    ['color', vehicleDrivers.color],
    ['archivedAt', vehicleDrivers.archivedAt],
    ['createdAt', vehicleDrivers.createdAt],
    ['displayName', users.displayName],
  ],
} as const satisfies Record<string, Cells>;

type Kind = keyof typeof BLOCKS;
const KINDS = Object.keys(BLOCKS) as Kind[];

function selectList(kind: Kind): SQL {
  let index = 0;
  const cells = KINDS.flatMap((block) =>
    BLOCKS[block].map(([, column]) => {
      const cell = block === kind ? sql`${column}` : typed(sql.raw('null'), column);
      return sql`${cell} as ${sql.raw(`c${index++}`)}`;
    })
  );
  return sql.join([sql.raw(`'${kind}' as k`), ...cells], sql`, `);
}

function decode<T>(kind: Kind, row: Record<string, unknown>): T {
  let offset = 0;
  for (const block of KINDS) {
    if (block === kind) break;
    offset += BLOCKS[block].length;
  }
  return Object.fromEntries(
    BLOCKS[kind].map(([name, column], i) => {
      const raw = row[`c${offset + i}`];
      return [name, raw === null || raw === undefined ? null : column.mapFromDriverValue(raw)];
    })
  ) as T;
}

export function driverDataStatement(vehicleId: string, period: Period): SQL {
  const from = new Date(period.from);
  const to = new Date(period.to);
  const spendCategories = [...GROUP_CATEGORIES.running, ...GROUP_CATEGORIES.ownership];
  const parts = [
    sql`select ${selectList('reading')} from ${odometerEntries} where ${and(eq(odometerEntries.vehicleId, vehicleId), lte(odometerEntries.recordedAt, to))}`,
    sql`select ${selectList('fillUp')} from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), isNotNull(expenses.mileage), lte(expenses.date, to))}`,
    sql`select ${selectList('trip')} from ${trips} where ${eq(trips.vehicleId, vehicleId)}`,
    sql`select ${selectList('spend')} from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), gte(expenses.date, from), lte(expenses.date, to), inArray(expenses.category, spendCategories))}`,
    sql`select ${selectList('driver')} from ${vehicleDrivers} left join ${users} on ${eq(users.id, vehicleDrivers.userId)} where ${eq(vehicleDrivers.vehicleId, vehicleId)}`,
  ];
  return sql.join(parts, sql` union all `);
}

interface Ordered {
  id: string;
  createdAt: Date | null;
}

const timeOf = (date: Date | null) => date?.getTime() ?? Number.NEGATIVE_INFINITY;

function byCreatedThenId(a: Ordered, b: Ordered): number {
  return timeOf(a.createdAt) - timeOf(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byDateThen<T extends Ordered>(date: (row: T) => Date) {
  return (a: T, b: T) => date(a).getTime() - date(b).getTime() || byCreatedThenId(a, b);
}

type PointRow = Ordered & { odometer: number | null; at: Date; driverId: string | null };
type SpendDecoded = Ordered & SpendRow & { date: Date };
type DriverRow = Ordered & {
  vehicleId: string;
  userId: string | null;
  name: string;
  color: string | null;
  archivedAt: Date | null;
  displayName: string | null;
};

export function assembleDriverData(rows: Record<string, unknown>[]): DriverData {
  const of = <T>(kind: Kind) =>
    rows.filter((row) => row.k === kind).map((row) => decode<T>(kind, row));
  const points = (kind: 'reading' | 'fillUp') =>
    of<PointRow>(kind)
      .sort(byDateThen((p) => p.at))
      .map((p) => ({ odometer: p.odometer ?? 0, at: p.at.getTime(), driverId: p.driverId }));
  const spans = of<{ start: number; end: number; at: Date; driverId: string | null }>('trip').map(
    (t) => ({ ...t, at: t.at.getTime() })
  );
  const spending = of<SpendDecoded>('spend')
    .sort(byDateThen((e) => e.date))
    .map(({ category, cents, volume, fuelType, payer, sourceType }) => ({
      category,
      cents,
      volume,
      fuelType,
      payer,
      sourceType,
    }));
  const drivers = of<DriverRow>('driver')
    .sort(byCreatedThenId)
    .map((d) => ({
      id: d.id,
      vehicleId: d.vehicleId,
      userId: d.userId,
      name: d.userId && d.displayName ? d.displayName : d.name,
      color: d.color,
      archived: d.archivedAt !== null,
    }));
  return { points: [...points('reading'), ...points('fillUp')], spans, spending, drivers };
}

export async function readDriverData(
  db: AppDb,
  vehicleId: string,
  period: Period
): Promise<DriverData> {
  const rows = await rawAll<Record<string, unknown>>(db, driverDataStatement(vehicleId, period));
  return assembleDriverData(rows);
}
