import { and, type Column, eq, gte, inArray, isNotNull, lte, type SQL, sql } from 'drizzle-orm';
import { jsonAggregate, jsonRecord, jsonTuple, rawAll, rawJsonValue } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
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
import { isElectricFuelType } from '../../db/types';
import { minorUnitScale } from '../../utils/money';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { attributeDistance, type OdometerPoint, type Period, type TripSpan } from './distance';
import { type DriverView, driverView, listDrivers, ownDriverId } from './repository';

export const DRIVER_RUNNING_CATEGORIES = ['fuel', 'maintenance', 'misc'] as const;
export const DRIVER_OWNERSHIP_CATEGORIES = ['financial', 'regulatory'] as const;

const SPLIT_CATEGORIES = [...DRIVER_RUNNING_CATEGORIES, ...DRIVER_OWNERSHIP_CATEGORIES];
const RUNNING_CATEGORIES = new Set<string>(DRIVER_RUNNING_CATEGORIES);

export interface Spending {
  category: string;
  cents: number;
  volume: number | null;
  fuelType: string | null;
  payer: string | null;
}

export interface SplitCost {
  category: string;
  cents: number;
  payer: string | null;
  date: number;
  createdAt: number;
  id: string;
}

export interface SplitScope {
  hideFinancials: boolean;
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
  spending: Spending[];
  costs: SplitCost[];
  drivers: DriverView[];
  scale: number;
}

const fieldsOf = (alias: string, keys: readonly string[]) =>
  Object.fromEntries(
    keys.map((key) => [key, sql`${sql.identifier(alias)}.${sql.identifier(key)}`])
  );

const inPeriod = (period: Period) => [
  gte(expenses.date, new Date(period.from)),
  lte(expenses.date, new Date(period.to)),
];

function spentInPeriod(vehicleId: string, period: Period): SQL {
  const row = jsonTuple([
    expenses.category,
    expenses.expenseAmount,
    expenses.volume,
    expenses.fuelType,
    expenses.paidByDriverId,
  ]);
  return sql`(select ${jsonAggregate(row)} from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), ...inPeriod(period))})`;
}

function splitCosts(vehicleId: string, period: Period, scope: SplitScope): SQL {
  const where = and(
    eq(expenses.vehicleId, vehicleId),
    ...inPeriod(period),
    inArray(expenses.category, SPLIT_CATEGORIES),
    scope.hideFinancials ? hiddenFinancialsScope() : undefined
  );
  const row = jsonTuple([
    expenses.category,
    expenses.expenseAmount,
    expenses.paidByDriverId,
    expenses.date,
    expenses.createdAt,
    expenses.id,
  ]);
  return sql`(select ${jsonAggregate(row)} from ${expenses} where ${where})`;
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

function carShareStatement(vehicleId: string, period: Period, split: SplitScope | null): SQL {
  const to = new Date(period.to);
  const readings = sql`(select ${jsonAggregate(jsonTuple([odometerEntries.odometer, odometerEntries.recordedAt, odometerEntries.driverId]))}
    from ${odometerEntries} where ${and(eq(odometerEntries.vehicleId, vehicleId), lte(odometerEntries.recordedAt, to))})`;
  const fillups = sql`(select ${jsonAggregate(jsonTuple([expenses.mileage, expenses.date, expenses.paidByDriverId]))}
    from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), isNotNull(expenses.mileage), lte(expenses.date, to))})`;
  const tripRows = sql`(select ${jsonAggregate(jsonTuple([trips.startOdometer, trips.endOdometer, trips.tripDate, trips.driverId]))}
    from ${trips} where ${eq(trips.vehicleId, vehicleId)})`;
  const costs = split ? splitCosts(vehicleId, period, split) : sql`null`;
  return sql`select ${driversInOrder(vehicleId)} as drivers,
    ${readings} as readings, ${fillups} as fillups, ${tripRows} as trips,
    ${spentInPeriod(vehicleId, period)} as spending, ${costs} as costs,
    ${ownerCurrency(vehicleId)} as currency,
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
  costs: unknown;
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

function spendingOf(rows: Tuple[]): Spending[] {
  return rows
    .map(([category, cents, volume, fuelType, payer]) => ({
      category: String(category),
      cents: num(cents),
      volume: volume === null || volume === undefined ? null : num(volume),
      fuelType: fuelType === null || fuelType === undefined ? null : String(fuelType),
      payer: idOf(payer),
    }))
    .filter((e) => RUNNING_CATEGORIES.has(e.category));
}

const byCreatedThenId = (a: SplitCost, b: SplitCost) =>
  (a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? -1 : 1) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function sameDateRunsInCreatedIdOrder(rows: readonly SplitCost[]): SplitCost[] {
  const runs: SplitCost[][] = [];
  for (const row of rows) {
    const run = runs.at(-1);
    if (run?.[0]?.date === row.date) run.push(row);
    else runs.push([row]);
  }
  return runs.flatMap((run) => run.sort(byCreatedThenId));
}

const createdMs = (raw: unknown) =>
  raw === null || raw === undefined ? Number.NEGATIVE_INFINITY : msOf(expenses.createdAt, raw);

function costsOf(rows: Tuple[]): SplitCost[] {
  return rows.map(([category, cents, payer, date, createdAt, id]) => ({
    category: String(category),
    cents: num(cents),
    payer: idOf(payer),
    date: msOf(expenses.date, date),
    createdAt: createdMs(createdAt),
    id: String(id),
  }));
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
  period: Period,
  split: SplitScope | null = null
): Promise<CarShareData> {
  const [row] = await rawAll<CarShareRow>(db, carShareStatement(vehicleId, period, split));
  return {
    car: carOf(row),
    period,
    points: [
      ...pointsOf(listOf<Tuple>(row?.readings), odometerEntries.recordedAt),
      ...pointsOf(listOf<Tuple>(row?.fillups), expenses.date),
    ],
    spans: spansOf(listOf<Tuple>(row?.trips)),
    spending: spendingOf(listOf<Tuple>(row?.spending)),
    costs: costsOf(listOf<Tuple>(row?.costs)),
    drivers: driversOf(vehicleId, listOf<DriverRecord>(row?.drivers)),
    scale: minorUnitScale(row?.currency ?? DEFAULT_CURRENCY),
  };
}

function splitCostsReadAlone(db: AppDb, vehicleId: string, period: Period, scope: SplitScope) {
  return db
    .select({
      category: expenses.category,
      cents: expenses.expenseAmount,
      payer: expenses.paidByDriverId,
      date: expenses.date,
      createdAt: expenses.createdAt,
      id: expenses.id,
    })
    .from(expenses)
    .where(
      and(
        eq(expenses.vehicleId, vehicleId),
        ...inPeriod(period),
        inArray(expenses.category, SPLIT_CATEGORIES),
        scope.hideFinancials ? hiddenFinancialsScope() : undefined
      )
    );
}

async function entriesReadAlone(db: AppDb, vehicleId: string, period: Period) {
  const to = new Date(period.to);
  const readings = await db
    .select({
      odometer: odometerEntries.odometer,
      at: odometerEntries.recordedAt,
      driverId: odometerEntries.driverId,
    })
    .from(odometerEntries)
    .where(and(eq(odometerEntries.vehicleId, vehicleId), lte(odometerEntries.recordedAt, to)));
  const fillUps = await db
    .select({ odometer: expenses.mileage, at: expenses.date, driverId: expenses.paidByDriverId })
    .from(expenses)
    .where(
      and(eq(expenses.vehicleId, vehicleId), isNotNull(expenses.mileage), lte(expenses.date, to))
    );
  const points = [...readings, ...fillUps].map((p) => ({
    odometer: p.odometer ?? 0,
    at: p.at.getTime(),
    driverId: p.driverId,
  }));
  const tripRows = await db
    .select({
      start: trips.startOdometer,
      end: trips.endOdometer,
      at: trips.tripDate,
      driverId: trips.driverId,
    })
    .from(trips)
    .where(eq(trips.vehicleId, vehicleId));
  const spans = tripRows.map((t) => ({ ...t, at: t.at.getTime() }));
  const expenseRows = await db
    .select({
      category: expenses.category,
      cents: expenses.expenseAmount,
      volume: expenses.volume,
      fuelType: expenses.fuelType,
      payer: expenses.paidByDriverId,
    })
    .from(expenses)
    .where(and(eq(expenses.vehicleId, vehicleId), ...inPeriod(period)));
  const spending = expenseRows.filter((e) => RUNNING_CATEGORIES.has(e.category));
  return { points, spans, spending };
}

export interface DevReadSteps {
  car: () => Promise<CarShareSettings>;
  scale: (ownerId: string) => Promise<number>;
}

export async function loadCarShareDataInSeparateReads(
  db: AppDb,
  vehicleId: string,
  period: Period,
  steps: DevReadSteps
): Promise<CarShareData> {
  const car = await steps.car();
  const scale = await steps.scale(car.userId);
  const entries = await entriesReadAlone(db, vehicleId, period);
  const drivers = await listDrivers(db, vehicleId);
  return { car, period, ...entries, drivers, costs: [], scale };
}

async function storedRulesReadAlone(db: AppDb, vehicleId: string): Promise<unknown> {
  const row = await db
    .select({ rules: vehicles.carShareRules })
    .from(vehicles)
    .where(eq(vehicles.id, vehicleId))
    .then(firstRow);
  return row?.rules;
}

export interface BalanceReadsAsDev {
  data: CarShareData;
  statsDrivers: DriverView[];
  ownDriverId: string | null;
}

export async function loadBalancesInSeparateReads(
  db: AppDb,
  vehicleId: string,
  read: { period: Period; split: SplitScope; viewerUserId: string },
  steps: DevReadSteps
): Promise<BalanceReadsAsDev> {
  const car = await steps.car();
  const carShareRules = await storedRulesReadAlone(db, vehicleId);
  const drivers = await listDrivers(db, vehicleId);
  const entries = await entriesReadAlone(db, vehicleId, read.period);
  const statsDrivers = await listDrivers(db, vehicleId);
  const costs = await splitCostsReadAlone(db, vehicleId, read.period, read.split);
  const ownDriver = await ownDriverId(db, vehicleId, read.viewerUserId);
  const scale = await steps.scale(car.userId);
  return {
    data: {
      car: { ...car, carShareRules },
      period: read.period,
      ...entries,
      drivers,
      costs: costs.map((cost) => ({
        ...cost,
        date: cost.date.getTime(),
        createdAt: cost.createdAt === null ? Number.NEGATIVE_INFINITY : cost.createdAt.getTime(),
      })),
      scale,
    },
    statsDrivers,
    ownDriverId: ownDriver,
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
