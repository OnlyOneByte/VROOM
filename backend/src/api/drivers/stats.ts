import { and, type Column, eq, gte, inArray, isNotNull, lte, type SQL, sql } from 'drizzle-orm';
import {
  jsonAggregate,
  jsonRecord,
  jsonTuple,
  rawAll,
  rawJsonValue,
  sqlTrue,
  sumNum,
} from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import {
  expenses,
  odometerEntries,
  trips,
  userPreferences,
  users,
  vehicleDrivers,
  vehicles,
} from '../../db/schema';
import { ELECTRIC_FUEL_TYPES } from '../../db/types';
import { minorUnitScale } from '../../utils/money';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { attributeDistance, type OdometerPoint, type Period, type TripSpan } from './distance';
import { type DriverView, driverView } from './repository';

export const DRIVER_RUNNING_CATEGORIES = ['fuel', 'maintenance', 'misc'] as const;
export const DRIVER_OWNERSHIP_CATEGORIES = ['financial', 'regulatory'] as const;

const SPLIT_CATEGORIES = [...DRIVER_RUNNING_CATEGORIES, ...DRIVER_OWNERSHIP_CATEGORIES];

export type CostGroup = 'running' | 'ownership';
type CostView = 'all' | 'visible';

const GROUP_SCOPES: Record<CostGroup, SQL> = {
  running: inArray(expenses.category, [...DRIVER_RUNNING_CATEGORIES]),
  ownership: inArray(expenses.category, [...DRIVER_OWNERSHIP_CATEGORIES]),
};

const VIEW_SCOPES: Record<CostView, () => SQL> = {
  all: sqlTrue,
  visible: hiddenFinancialsScope,
};

const GROUP_NAMES = Object.keys(GROUP_SCOPES) as CostGroup[];
const VIEW_NAMES = Object.keys(VIEW_SCOPES) as CostView[];

export interface GroupSpending {
  cents: number;
  first: number | null;
}

export interface PayerSpending {
  payer: string | null;
  fuel: number[];
  charge: number[];
  groups: Record<CostGroup, Record<CostView, GroupSpending>>;
}

export interface CarShareSettings {
  userId: string;
  carShareEnabled: boolean;
  carShareRules: unknown;
}

export interface CarShareData {
  car: CarShareSettings | null;
  period: Period;
  points: OdometerPoint[];
  spans: TripSpan[];
  spending: PayerSpending[];
  drivers: DriverView[];
  scale: number;
}

const PARTS = GROUP_NAMES.flatMap((group) => VIEW_NAMES.map((view) => ({ group, view })));

const partKey = (part: { group: CostGroup; view: CostView }) => `${part.group}_${part.view}`;
const PART_KEYS = PARTS.map(partKey);
const centsKey = (key: string) => `${key}_cents`;
const firstKey = (key: string) => `${key}_first`;

const fieldsOf = (alias: string, keys: readonly string[]) =>
  Object.fromEntries(
    keys.map((key) => [key, sql`${sql.identifier(alias)}.${sql.identifier(key)}`])
  );

function scannedExpenses(vehicleId: string, period: Period): SQL {
  const isFuel = eq(expenses.category, 'fuel');
  const electric = inArray(expenses.fuelType, [...ELECTRIC_FUEL_TYPES]);
  const volume = sql`coalesce(${expenses.volume}, 0)`;
  const scanOrder = sql`${expenses.category}, ${expenses.date}, coalesce(${expenses.createdAt}, 0), ${expenses.id}`;
  const parts = PARTS.map(
    (part) =>
      sql`case when ${GROUP_SCOPES[part.group]} and ${VIEW_SCOPES[part.view]()} then ${expenses.expenseAmount} end as ${sql.identifier(partKey(part))}`
  );
  return sql`select ${expenses.paidByDriverId} as payer,
    row_number() over (order by ${scanOrder}) as pos,
    case when ${isFuel} and not coalesce(${electric}, false) then ${volume} end as fuel,
    case when ${isFuel} and ${electric} then ${volume} end as charge,
    ${sql.join(parts, sql`, `)}
    from ${expenses}
    where ${and(eq(expenses.vehicleId, vehicleId), gte(expenses.date, new Date(period.from)), lte(expenses.date, new Date(period.to)), inArray(expenses.category, SPLIT_CATEGORIES))}`;
}

function spendingByPayer(vehicleId: string, period: Period): SQL {
  const e = fieldsOf('e', ['payer', 'pos', 'fuel', 'charge', ...PART_KEYS]);
  const purchases = (kind: 'fuel' | 'charge') => jsonAggregate(e[kind]);
  const parts = PART_KEYS.flatMap((key) => [
    sql`${sumNum(e[key])} as ${sql.identifier(centsKey(key))}`,
    sql`min(case when ${e[key]} is not null then ${e.pos} end) as ${sql.identifier(firstKey(key))}`,
  ]);
  const grouped = sql`select ${e.payer} as payer, ${purchases('fuel')} as fuel,
    ${purchases('charge')} as charge, ${sql.join(parts, sql`, `)}
    from (${scannedExpenses(vehicleId, period)}) e
    group by ${e.payer}`;
  const keys = ['payer', 'fuel', 'charge', ...PART_KEYS.flatMap((k) => [centsKey(k), firstKey(k)])];
  return sql`(select ${jsonAggregate(jsonRecord(fieldsOf('s', keys)))} from (${grouped}) s)`;
}

const DRIVER_FIELDS = {
  id: vehicleDrivers.id,
  userId: vehicleDrivers.userId,
  name: vehicleDrivers.name,
  color: vehicleDrivers.color,
  archivedAt: vehicleDrivers.archivedAt,
  displayName: users.displayName,
} satisfies Record<string, Column>;

function driversInOrder(vehicleId: string): SQL {
  const columns = Object.entries(DRIVER_FIELDS).map(
    ([key, column]) => sql`${column} as ${sql.identifier(key)}`
  );
  const ordered = sql`select ${sql.join(columns, sql`, `)},
    row_number() over (order by ${vehicleDrivers.createdAt}) as ord
    from ${vehicleDrivers} left join ${users} on ${eq(users.id, vehicleDrivers.userId)}
    where ${eq(vehicleDrivers.vehicleId, vehicleId)}`;
  const record = jsonRecord(fieldsOf('d', [...Object.keys(DRIVER_FIELDS), 'ord']));
  return sql`(select ${jsonAggregate(record)} from (${ordered}) d)`;
}

const carColumn = (vehicleId: string, column: Column) =>
  sql`(select ${column} from ${vehicles} where ${eq(vehicles.id, vehicleId)})`;

const ownerCurrency = (vehicleId: string) =>
  sql`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, carColumn(vehicleId, vehicles.userId))})`;

function carShareStatement(vehicleId: string, period: Period): SQL {
  const to = new Date(period.to);
  const readings = sql`(select ${jsonAggregate(jsonTuple([odometerEntries.odometer, odometerEntries.recordedAt, odometerEntries.driverId]))}
    from ${odometerEntries} where ${and(eq(odometerEntries.vehicleId, vehicleId), lte(odometerEntries.recordedAt, to))})`;
  const fillups = sql`(select ${jsonAggregate(jsonTuple([expenses.mileage, expenses.date, expenses.paidByDriverId]))}
    from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), isNotNull(expenses.mileage), lte(expenses.date, to))})`;
  const tripRows = sql`(select ${jsonAggregate(jsonTuple([trips.startOdometer, trips.endOdometer, trips.tripDate, trips.driverId]))}
    from ${trips} where ${eq(trips.vehicleId, vehicleId)})`;
  return sql`select ${driversInOrder(vehicleId)} as drivers,
    ${readings} as readings, ${fillups} as fillups, ${tripRows} as trips,
    ${spendingByPayer(vehicleId, period)} as spending, ${ownerCurrency(vehicleId)} as currency,
    ${carColumn(vehicleId, vehicles.userId)} as owner_id,
    ${carColumn(vehicleId, vehicles.carShareEnabled)} as share_enabled,
    ${carColumn(vehicleId, vehicles.carShareRules)} as share_rules`;
}

interface CarShareRow {
  currency: string | null;
  owner_id: string | null;
  share_enabled: unknown;
  share_rules: unknown;
  drivers: unknown;
  readings: unknown;
  fillups: unknown;
  trips: unknown;
  spending: unknown;
}

interface DriverRecord {
  id: string;
  userId: string | null;
  name: string;
  color: string | null;
  archivedAt: number | null;
  displayName: string | null;
  ord: number;
}

type Tuple = (number | string | null)[];

const listOf = <T>(value: unknown): T[] => rawJsonValue<T[]>(value) ?? [];
const num = (value: unknown) => Number(value ?? 0);
const idOf = (value: unknown) => (value === null || value === undefined ? null : String(value));
const msOf = (column: Column, raw: unknown) =>
  raw === null || raw === undefined ? 0 : (column.mapFromDriverValue(raw) as Date).getTime();

function pointsOf(rows: Tuple[], at: Column): OdometerPoint[] {
  return rows.map(([odometer, seconds, driverId]) => ({
    odometer: num(odometer),
    at: msOf(at, seconds),
    driverId: idOf(driverId),
  }));
}

function spansOf(rows: Tuple[]): TripSpan[] {
  return rows.map(([start, end, seconds, driverId]) => ({
    start: num(start),
    end: num(end),
    at: msOf(trips.tripDate, seconds),
    driverId: idOf(driverId),
  }));
}

const volumesOf = (value: unknown): number[] =>
  listOf<number | string | null>(value).flatMap((volume) => (volume === null ? [] : [num(volume)]));

const firstOf = (value: unknown) => (value === null || value === undefined ? null : num(value));

function payerOf(row: Record<string, unknown>): PayerSpending {
  const part = (group: CostGroup, view: CostView): GroupSpending => {
    const key = partKey({ group, view });
    return { cents: num(row[centsKey(key)]), first: firstOf(row[firstKey(key)]) };
  };
  const views = (group: CostGroup) =>
    Object.fromEntries(VIEW_NAMES.map((view) => [view, part(group, view)])) as Record<
      CostView,
      GroupSpending
    >;
  return {
    payer: idOf(row.payer),
    fuel: volumesOf(row.fuel),
    charge: volumesOf(row.charge),
    groups: { running: views('running'), ownership: views('ownership') },
  };
}

function driversOf(vehicleId: string, records: DriverRecord[]): DriverView[] {
  return [...records]
    .sort((a, b) => num(a.ord) - num(b.ord))
    .map((d) =>
      driverView(
        {
          id: d.id,
          vehicleId,
          userId: d.userId,
          name: d.name,
          color: d.color,
          archivedAt:
            d.archivedAt === null ? null : new Date(msOf(vehicleDrivers.archivedAt, d.archivedAt)),
        },
        d.displayName
      )
    );
}

const firstScanned = (s: PayerSpending) =>
  Math.min(...GROUP_NAMES.map((group) => s.groups[group].all.first ?? Number.POSITIVE_INFINITY));

const fromDriver = (column: Column, raw: unknown) =>
  raw === null || raw === undefined ? null : column.mapFromDriverValue(raw);

function carOf(row: CarShareRow | undefined): CarShareSettings | null {
  if (!row?.owner_id) return null;
  return {
    userId: row.owner_id,
    carShareEnabled: fromDriver(vehicles.carShareEnabled, row.share_enabled) === true,
    carShareRules: fromDriver(vehicles.carShareRules, row.share_rules),
  };
}

export async function loadCarShareData(
  db: AppDb,
  vehicleId: string,
  period: Period
): Promise<CarShareData> {
  const [row] = await rawAll<CarShareRow>(db, carShareStatement(vehicleId, period));
  const drivers = driversOf(vehicleId, listOf<DriverRecord>(row?.drivers));
  const spending = listOf<Record<string, unknown>>(row?.spending).map(payerOf);
  return {
    car: carOf(row),
    period,
    points: [
      ...pointsOf(listOf<Tuple>(row?.readings), odometerEntries.recordedAt),
      ...pointsOf(listOf<Tuple>(row?.fillups), expenses.date),
    ],
    spans: spansOf(listOf<Tuple>(row?.trips)),
    spending: [...spending].sort((a, b) => firstScanned(a) - firstScanned(b)),
    drivers,
    scale: minorUnitScale(row?.currency ?? DEFAULT_CURRENCY),
  };
}

export interface StatsOptions {
  withEstimates: boolean;
  viewerUserId: string;
  everyone: boolean;
  includeCarCosts: boolean;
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

const MICRO_UNITS = 1_000_000;

const toMicroUnits = (volume: number) => Math.round(volume * MICRO_UNITS);

const exactSum = (volumes: readonly number[]) =>
  volumes.reduce((sum, volume) => sum + toMicroUnits(volume), 0) / MICRO_UNITS;

export function driverStats(data: CarShareData, options: StatsOptions) {
  const { period, points, spans, drivers, spending, scale } = data;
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
    exactSum(
      spending
        .filter((s) => !payer || s.payer === payer)
        .flatMap((s) => (electric ? s.charge : s.fuel))
    );
  const runningOf = (s: PayerSpending) => s.groups.running.all.cents;
  const centsPaidBy = (payer: string) =>
    spending.reduce((sum, s) => sum + (s.payer === payer ? runningOf(s) : 0), 0);
  const runningCents = spending.reduce((sum, s) => sum + runningOf(s), 0);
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
        runningCostsPaid: centsPaidBy(d.id) / scale,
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
    runningCosts: options.includeCarCosts ? runningCents / scale : null,
    costPerDistance:
      options.includeCarCosts && costRate !== null ? round(costRate / scale, 4) : null,
    drivers: figures,
  };
}
