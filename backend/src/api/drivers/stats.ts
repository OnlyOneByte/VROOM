import { and, type Column, eq, gte, inArray, isNotNull, lte, type SQL, sql } from 'drizzle-orm';
import { rawAll, typed } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import { expenses, odometerEntries, trips, users, vehicleDrivers } from '../../db/schema';
import { isElectricFuelType } from '../../db/types';
import { attributeDistance, type OdometerPoint, type Period, type TripSpan } from './distance';
import { type DriverView, driverView } from './repository';

export const DRIVER_RUNNING_CATEGORIES = ['fuel', 'maintenance', 'misc'] as const;
export const DRIVER_OWNERSHIP_CATEGORIES = ['financial', 'regulatory'] as const;

const RUNNING_CATEGORIES = new Set<string>(DRIVER_RUNNING_CATEGORIES);
const SPLIT_CATEGORIES = [...DRIVER_RUNNING_CATEGORIES, ...DRIVER_OWNERSHIP_CATEGORIES];

const SLOTS = {
  odometer: trips.startOdometer,
  endOdometer: trips.endOdometer,
  at: trips.tripDate,
  driverId: trips.driverId,
  category: expenses.category,
  cents: expenses.expenseAmount,
  volume: expenses.volume,
  fuelType: expenses.fuelType,
  sourceType: expenses.sourceType,
  userId: vehicleDrivers.userId,
  name: vehicleDrivers.name,
  color: vehicleDrivers.color,
  archivedAt: vehicleDrivers.archivedAt,
  displayName: users.displayName,
} satisfies Record<string, Column>;

type Slot = keyof typeof SLOTS;
type Cells = { [S in Slot]: (typeof SLOTS)[S]['_']['data'] | null };
type Kind = 'reading' | 'fillup' | 'trip' | 'expense' | 'driver';

const SLOT_NAMES = Object.keys(SLOTS) as Slot[];

interface Branch {
  kind: Kind;
  cells: Partial<Record<Slot, Column>>;
  from: SQL;
}

function branchSql({ kind, cells, from }: Branch): SQL {
  const columns = SLOT_NAMES.map((slot, i) => {
    const value = cells[slot] ?? typed(sql`null`, SLOTS[slot]);
    return sql`${value} as ${sql.raw(`c${i}`)}`;
  });
  return sql`select ${sql.raw(`'${kind}'`)} as k, ${sql.join(columns, sql`, `)} ${from}`;
}

function decodeCells(row: Record<string, unknown>): Cells {
  const entries = SLOT_NAMES.map((slot, i) => {
    const raw = row[`c${i}`];
    return [slot, raw === null || raw === undefined ? null : SLOTS[slot].mapFromDriverValue(raw)];
  });
  return Object.fromEntries(entries) as Cells;
}

function carShareBranches(vehicleId: string, period: Period): Branch[] {
  const from = new Date(period.from);
  const to = new Date(period.to);
  return [
    {
      kind: 'reading',
      cells: {
        odometer: odometerEntries.odometer,
        at: odometerEntries.recordedAt,
        driverId: odometerEntries.driverId,
      },
      from: sql`from ${odometerEntries} where ${and(eq(odometerEntries.vehicleId, vehicleId), lte(odometerEntries.recordedAt, to))}`,
    },
    {
      kind: 'fillup',
      cells: { odometer: expenses.mileage, at: expenses.date, driverId: expenses.paidByDriverId },
      from: sql`from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), isNotNull(expenses.mileage), lte(expenses.date, to))}`,
    },
    {
      kind: 'trip',
      cells: {
        odometer: trips.startOdometer,
        endOdometer: trips.endOdometer,
        at: trips.tripDate,
        driverId: trips.driverId,
      },
      from: sql`from ${trips} where ${eq(trips.vehicleId, vehicleId)}`,
    },
    {
      kind: 'expense',
      cells: {
        category: expenses.category,
        cents: expenses.expenseAmount,
        volume: expenses.volume,
        fuelType: expenses.fuelType,
        driverId: expenses.paidByDriverId,
        sourceType: expenses.sourceType,
      },
      from: sql`from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), gte(expenses.date, from), lte(expenses.date, to), inArray(expenses.category, SPLIT_CATEGORIES))}`,
    },
    {
      kind: 'driver',
      cells: {
        driverId: vehicleDrivers.id,
        at: vehicleDrivers.createdAt,
        userId: vehicleDrivers.userId,
        name: vehicleDrivers.name,
        color: vehicleDrivers.color,
        archivedAt: vehicleDrivers.archivedAt,
        displayName: users.displayName,
      },
      from: sql`from ${vehicleDrivers} left join ${users} on ${eq(users.id, vehicleDrivers.userId)} where ${eq(vehicleDrivers.vehicleId, vehicleId)}`,
    },
  ];
}

export interface SpendingRow {
  category: string;
  cents: number;
  volume: number | null;
  fuelType: string | null;
  payer: string | null;
  sourceType: string | null;
}

export interface CarShareData {
  period: Period;
  points: OdometerPoint[];
  spans: TripSpan[];
  spending: SpendingRow[];
  drivers: DriverView[];
}

const atMs = (cells: Cells) => cells.at?.getTime() ?? 0;

function pointOf(cells: Cells): OdometerPoint {
  return { odometer: cells.odometer ?? 0, at: atMs(cells), driverId: cells.driverId };
}

function spanOf(cells: Cells): TripSpan {
  return {
    start: cells.odometer ?? 0,
    end: cells.endOdometer ?? 0,
    at: atMs(cells),
    driverId: cells.driverId,
  };
}

function spendingOf(cells: Cells): SpendingRow {
  return {
    category: cells.category ?? '',
    cents: cells.cents ?? 0,
    volume: cells.volume,
    fuelType: cells.fuelType,
    payer: cells.driverId,
    sourceType: cells.sourceType,
  };
}

function driverOf(vehicleId: string, cells: Cells): DriverView {
  const driver = {
    id: cells.driverId ?? '',
    vehicleId,
    userId: cells.userId,
    name: cells.name ?? '',
    color: cells.color,
    archivedAt: cells.archivedAt,
  };
  return driverView(driver, cells.displayName);
}

export async function loadCarShareData(
  db: AppDb,
  vehicleId: string,
  period: Period
): Promise<CarShareData> {
  const query = sql.join(carShareBranches(vehicleId, period).map(branchSql), sql` union all `);
  const rows = await rawAll<{ k: Kind } & Record<string, unknown>>(db, query);
  const decoded = rows.map((row) => ({ kind: row.k, cells: decodeCells(row) }));
  const of = (kind: Kind) => decoded.filter((row) => row.kind === kind).map((row) => row.cells);
  const drivers = of('driver').sort((a, b) => atMs(a) - atMs(b));
  return {
    period,
    points: [...of('reading'), ...of('fillup')].map(pointOf),
    spans: of('trip').map(spanOf),
    spending: of('expense').map(spendingOf),
    drivers: drivers.map((cells) => driverOf(vehicleId, cells)),
  };
}

export interface StatsOptions {
  withEstimates: boolean;
  viewerUserId: string;
  everyone: boolean;
  includeCarCosts: boolean;
  scale: number;
}

export interface DriverFigures {
  driverId: string;
  name: string;
  color: string | null;
  archived: boolean;
  you: boolean;
  distance: { trips: number; estimated: number; total: number };
  share: number | null;
  fuelBought: number;
  fuelUsed: number | null;
  chargeBought: number;
  chargeUsed: number | null;
  runningCostsPaid: number;
}

const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

export function driverStats(data: CarShareData, options: StatsOptions) {
  const { period, points, spans, drivers } = data;
  const spending = data.spending.filter((e) => RUNNING_CATEGORIES.has(e.category));
  const distances = attributeDistance(points, spans, period, options.withEstimates);
  const totalOf = (key: string | null) => {
    const row = distances.get(key);
    return row ? row.trips + row.estimated : 0;
  };

  const attributed = drivers.reduce((sum, d) => sum + totalOf(d.id), 0);
  const unattributed = [...distances.keys()]
    .filter((key) => !drivers.some((d) => d.id === key))
    .reduce((sum, key) => sum + totalOf(key), 0);
  const totalDistance = attributed + unattributed;
  const boughtOf = (electric: boolean, payer?: string) =>
    spending.reduce((sum, e) => {
      const counts =
        e.category === 'fuel' &&
        isElectricFuelType(e.fuelType) === electric &&
        (!payer || e.payer === payer);
      return sum + (counts ? (e.volume ?? 0) : 0);
    }, 0);
  const centsPaidBy = (payer: string) =>
    spending.reduce((sum, e) => sum + (e.payer === payer ? e.cents : 0), 0);
  const runningCents = spending.reduce((sum, e) => sum + e.cents, 0);
  const perDistance = (amount: number) => (totalDistance > 0 ? amount / totalDistance : null);
  const fuelRate = perDistance(boughtOf(false));
  const chargeRate = perDistance(boughtOf(true));
  const used = (rate: number | null, distance: number) =>
    rate === null ? null : round(rate * distance);

  const figures: DriverFigures[] = drivers
    .filter((d) => options.everyone || d.userId === options.viewerUserId)
    .filter((d) => !d.archived || totalOf(d.id) > 0 || centsPaidBy(d.id) > 0)
    .map((d) => {
      const row = distances.get(d.id) ?? { trips: 0, estimated: 0 };
      const total = row.trips + row.estimated;
      return {
        driverId: d.id,
        name: d.name,
        color: d.color,
        archived: d.archived,
        you: d.userId === options.viewerUserId,
        distance: { trips: row.trips, estimated: row.estimated, total },
        share: options.everyone && attributed > 0 ? round(total / attributed, 4) : null,
        fuelBought: round(boughtOf(false, d.id)),
        fuelUsed: options.includeCarCosts ? used(fuelRate, total) : null,
        chargeBought: round(boughtOf(true, d.id)),
        chargeUsed: options.includeCarCosts ? used(chargeRate, total) : null,
        runningCostsPaid: centsPaidBy(d.id) / options.scale,
      };
    });

  const costRate = perDistance(runningCents);
  return {
    period: {
      from: new Date(period.from).toISOString(),
      to: new Date(period.to).toISOString(),
    },
    estimates: options.withEstimates,
    scope: options.everyone ? ('everyone' as const) : ('own' as const),
    distance: options.everyone ? { total: totalDistance, attributed, unattributed } : null,
    runningCosts: options.includeCarCosts ? runningCents / options.scale : null,
    costPerDistance:
      options.includeCarCosts && costRate !== null ? round(costRate / options.scale, 4) : null,
    drivers: figures,
  };
}
