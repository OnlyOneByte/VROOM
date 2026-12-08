import { and, asc, eq, gte, inArray, isNotNull, lt, or, type SQL, sql } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { sqlFalse } from '../../db/dialect';
import {
  expenses,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
  vehicles,
} from '../../db/schema';
import { isElectricFuelType } from '../../db/types';
import { DatabaseError, ValidationError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES, parseUnitPreferences, type UnitPreferences } from '../../types';
import {
  buildExpenseByCategory,
  buildMonthlyExpenseTrends,
  computeEfficiencyPoint,
  computeMileageScore,
  computeRegularityScore,
  type FuelEfficiencyPoint,
  type FuelExpenseRow,
  type FuelRow,
  type GeneralExpenseRow,
  sameEnergyPairs,
  sortByVehicleThenDate,
  toMonthKey,
  zonedCalendar,
} from '../../utils/analytics-charts';
import { logger } from '../../utils/logger';
import { canonicalScale } from '../../utils/unit-conversions';
import {
  hiddenFinancialsScope,
  ownedVehiclesScope,
  type ReadableVehicle,
  readableExpensesScope,
  readableVehiclesScope,
} from '../../utils/vehicle-access';
import { termInForceAt } from '../insurance/in-force';
import { FinancingAnalytics, type FinancingData, type InsuranceData } from './financing';
import {
  addInterval,
  buildFuelAdvancedFromData,
  buildFuelStatsFromData,
  computeAverageEfficiency,
  type EfficiencyTotals,
  efficiencyIntervals,
  emptyTotals,
  type FleetUnitConverter,
  type FuelAdvancedData,
  type FuelStatsData,
  costPerDistance as fleetCostPerDistance,
  fleetUnitConverter,
  fuelAggregatesOf,
  pooledEfficiency,
  vehicleUnitsFor,
} from './fuel';
import { type AnalyticsPreload, type DateRange, toDate, type VehicleFilter } from './shared';
import {
  VehicleAnalytics,
  type VehicleExpensesData,
  type VehicleHealthData,
  type VehicleTCOData,
} from './vehicle';
import { vehicleName } from './vehicle-scope';

export type { FuelEfficiencyPoint } from '../../utils/analytics-charts';
export type { FinancingData, InsuranceData } from './financing';
export type { FuelAdvancedData, FuelStatsData } from './fuel';
export type { AnalyticsPreload, DateRange, VehicleFilter } from './shared';
export { monthsBetween, toDate } from './shared';
export type { TcoBucket, VehicleExpensesData, VehicleTCOData } from './vehicle';
export { calendarYearRange, monthsOwnedInYear, tcoBucket } from './vehicle';

function vehicleFilterCondition(
  column: typeof expenses.vehicleId | typeof vehicles.id,
  filter: VehicleFilter
): SQL | undefined {
  if (!filter) return undefined;
  return filter.length > 0 ? inArray(column, [...filter]) : sqlFalse();
}

function ownerScope(
  userId: string,
  filter: VehicleFilter,
  readable: readonly ReadableVehicle[] | undefined
): SQL[] {
  if (readable) return [readableExpensesScope(readable)];
  const vehicleCondition = vehicleFilterCondition(expenses.vehicleId, filter);
  return vehicleCondition
    ? [eq(expenses.userId, userId), vehicleCondition]
    : [eq(expenses.userId, userId)];
}

interface WindowRow extends GeneralExpenseRow {
  chargerType: string | null;
  current: number;
  previousFuel: number;
  maintenance: number;
}

function asGeneralRow(r: WindowRow): GeneralExpenseRow {
  return {
    id: r.id,
    vehicleId: r.vehicleId,
    category: r.category,
    description: r.description,
    expenseAmount: r.expenseAmount,
    date: r.date,
    mileage: r.mileage,
    volume: r.volume,
    fuelType: r.fuelType,
    missedFillup: r.missedFillup,
  };
}

function asFuelRow(r: WindowRow): FuelExpenseRow {
  return {
    date: r.date,
    mileage: r.mileage,
    volume: r.volume,
    fuelType: r.fuelType,
    chargerType: r.chargerType,
    missedFillup: r.missedFillup,
    expenseAmount: r.expenseAmount,
    vehicleId: r.vehicleId,
  };
}

function toVehicleFilter(vehicles: string | VehicleFilter): VehicleFilter {
  return typeof vehicles === 'string' ? [vehicles] : vehicles;
}

function yearToDateSpending(
  rows: Array<{ date: Date | number | null; expenseAmount: number }>,
  range: DateRange,
  ytdStart?: number
): number {
  const lastInstant = new Date(range.end * 1000 - 1);
  const yearStart =
    ytdStart != null ? ytdStart * 1000 : Date.UTC(lastInstant.getUTCFullYear(), 0, 1);
  let total = 0;
  for (const row of rows) {
    if (row.date != null && toDate(row.date).getTime() >= yearStart) total += row.expenseAmount;
  }
  return total;
}

export interface QuickStatsData {
  vehicleCount: number;
  ytdSpending: number;
  avgEfficiency: number | null;
  costPerDistance: number | null;
  fleetHealthScore: number;
  units: { distanceUnit: string; volumeUnit: string; chargeUnit: string };
}

export interface CrossVehicleData {
  monthlyExpenseTrends: Array<{ month: string; amount: number }>;
  expenseByCategory: Array<{ category: string; amount: number; percentage: number }>;
  vehicleCostComparison: Array<{
    vehicleId: string;
    vehicleName: string;
    totalCost: number;
    costPerDistance: number | null;
  }>;
  fuelEfficiencyComparison: Array<{
    month: string;
    vehicles: Array<{ vehicleId: string; vehicleName: string; efficiency: number }>;
  }>;
  units: { distanceUnit: string; volumeUnit: string; chargeUnit: string };
}

export interface AnalyticsSummaryData {
  quickStats: QuickStatsData;
  fuelStats: FuelStatsData;
  fuelAdvanced: FuelAdvancedData;
}

export class AnalyticsRepository {
  private vehicleNameCache = new Map<string, { data: Map<string, string>; timestamp: number }>();
  private static readonly VEHICLE_NAME_CACHE_TTL = 5_000;
  private static readonly VEHICLE_NAME_CACHE_MAX_SIZE = 100;

  private db: AsyncAppDatabase;

  private financing: FinancingAnalytics;

  private vehicle: VehicleAnalytics;

  constructor(db: AsyncAppDatabase) {
    this.db = db;
    this.financing = new FinancingAnalytics(db, {
      namesOf: (userId, filter, readable, preload) =>
        this.vehicleNamesOf(userId, filter, readable, preload),
      nameMap: (userId) => this.queryVehicleNameMap(userId),
    });
    this.vehicle = new VehicleAnalytics(db, {
      nameMap: (userId, filter) => this.queryVehicleNameMap(userId, filter),
      coveredVehicleIds: (vehicleIds, userId, timeZone) =>
        this.queryCoveredVehicleIds(vehicleIds, userId, timeZone),
      allExpenses: (userId, range, filter, hideFinancials) =>
        this.queryAllExpenses(userId, range, filter, hideFinancials),
      allVehicleUnits: (userId) => this.getAllVehicleUnits(userId),
    });
  }

  private getCachedVehicleNames(cacheKey: string, now: number): Map<string, string> | undefined {
    const cached = this.vehicleNameCache.get(cacheKey);
    if (cached && now - cached.timestamp < AnalyticsRepository.VEHICLE_NAME_CACHE_TTL) {
      return cached.data;
    }
    return undefined;
  }

  private storeVehicleNameCache(cacheKey: string, data: Map<string, string>, now: number): void {
    if (this.vehicleNameCache.size >= AnalyticsRepository.VEHICLE_NAME_CACHE_MAX_SIZE) {
      this.vehicleNameCache.clear();
    }
    this.vehicleNameCache.set(cacheKey, { data, timestamp: now });
  }

  // Do not reuse for getAllVehicleUnits: that path must throw on invalid prefs, not default.
  private resolveUnitsOrDefault(row: { unitPreferences: unknown } | undefined): UnitPreferences {
    if (!row) return { ...DEFAULT_UNIT_PREFERENCES };
    const parsed = parseUnitPreferences(row.unitPreferences);
    return parsed ?? { ...DEFAULT_UNIT_PREFERENCES };
  }

  async getUserUnits(userId: string): Promise<UnitPreferences> {
    try {
      const rows = await this.db
        .select({ unitPreferences: userPreferences.unitPreferences })
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);

      return this.resolveUnitsOrDefault(rows[0]);
    } catch (error) {
      throw new DatabaseError('Failed to read user unit preferences', error);
    }
  }

  async getVehicleUnits(vehicleId: string): Promise<UnitPreferences> {
    try {
      const rows = await this.db
        .select({ unitPreferences: vehicles.unitPreferences })
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      return this.resolveUnitsOrDefault(rows[0]);
    } catch (error) {
      throw new DatabaseError('Failed to read vehicle unit preferences', error);
    }
  }

  async getAllVehicleUnits(
    userId: string,
    readable?: readonly ReadableVehicle[]
  ): Promise<Map<string, UnitPreferences>> {
    try {
      const rows = await this.db
        .select({ id: vehicles.id, unitPreferences: vehicles.unitPreferences })
        .from(vehicles)
        .where(readable ? readableVehiclesScope(readable) : ownedVehiclesScope(userId));

      const result = new Map<string, UnitPreferences>();
      for (const row of rows) {
        const parsed = parseUnitPreferences(row.unitPreferences);
        if (!parsed) {
          throw new ValidationError(`Vehicle ${row.id} has invalid unit preferences`);
        }
        result.set(row.id, parsed);
      }
      return result;
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new DatabaseError('Failed to read vehicle unit preferences', error);
    }
  }

  private userUnitsOf(userId: string, preload?: AnalyticsPreload): Promise<UnitPreferences> {
    if (preload?.preferences === undefined) return this.getUserUnits(userId);
    return Promise.resolve(this.resolveUnitsOrDefault(preload.preferences ?? undefined));
  }

  private vehicleUnitsOf(
    userId: string,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, UnitPreferences>> {
    if (!preload?.vehicles) return this.getAllVehicleUnits(userId, readable);
    const result = new Map<string, UnitPreferences>();
    for (const vehicle of preload.vehicles.values()) {
      const parsed = parseUnitPreferences(vehicle.unitPreferences);
      if (!parsed) {
        return Promise.reject(
          new ValidationError(`Vehicle ${vehicle.id} has invalid unit preferences`)
        );
      }
      result.set(vehicle.id, parsed);
    }
    return Promise.resolve(result);
  }

  private vehicleNamesOf(
    userId: string,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, string>> {
    const known = preload?.vehicles;
    if (!known) return this.queryVehicleNameMap(userId, filter, readable);
    const picked = filter ? new Set(filter) : undefined;
    const ids = readable
      ? readable.map((v) => v.vehicleId)
      : [...known.keys()].filter((id) => !picked || picked.has(id));
    const names = new Map<string, string>();
    for (const id of ids) {
      const vehicle = known.get(id);
      if (vehicle) names.set(id, vehicleName(vehicle));
    }
    return Promise.resolve(names);
  }

  private async queryExpenseWindow(
    userId: string,
    range: DateRange,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    extra: { previousFuel?: DateRange; maintenanceOf?: readonly { id: string; ownerId: string }[] }
  ) {
    const scoped = and(...ownerScope(userId, filter, readable));
    const within = (window: DateRange) =>
      and(
        gte(expenses.date, new Date(window.start * 1000)),
        lt(expenses.date, new Date(window.end * 1000))
      );
    const current = and(scoped, within(range)) as SQL;
    const previousFuel = extra.previousFuel
      ? (and(scoped, eq(expenses.category, 'fuel'), within(extra.previousFuel)) as SQL)
      : sqlFalse();
    const maintenance = extra.maintenanceOf?.length
      ? (and(
          or(
            ...extra.maintenanceOf.map((v) =>
              and(eq(expenses.vehicleId, v.id), eq(expenses.userId, v.ownerId))
            )
          ),
          eq(expenses.category, 'maintenance')
        ) as SQL)
      : sqlFalse();
    const flag = (condition: SQL) => sql<number>`case when ${condition} then 1 else 0 end`;
    const carIds = readable
      ? [
          ...new Set([
            ...readable.map((v) => v.vehicleId),
            ...(extra.maintenanceOf ?? []).map((v) => v.id),
          ]),
        ]
      : null;
    const indexed = carIds
      ? carIds.length > 0
        ? inArray(expenses.vehicleId, carIds)
        : sqlFalse()
      : eq(expenses.userId, userId);
    const branches = [
      current,
      extra.previousFuel && previousFuel,
      extra.maintenanceOf?.length && maintenance,
    ];
    const rows: WindowRow[] = await this.db
      .select({
        id: expenses.id,
        vehicleId: expenses.vehicleId,
        category: expenses.category,
        description: expenses.description,
        expenseAmount: expenses.expenseAmount,
        date: expenses.date,
        mileage: expenses.mileage,
        volume: expenses.volume,
        fuelType: expenses.fuelType,
        missedFillup: expenses.missedFillup,
        chargerType: expenses.chargerType,
        current: flag(current),
        previousFuel: flag(previousFuel),
        maintenance: flag(maintenance),
      })
      .from(expenses)
      .where(and(indexed, or(...branches.filter((b): b is SQL => Boolean(b)))))
      .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id));
    const currentRows = rows.filter((r) => Number(r.current) === 1);
    return {
      allExpenses: currentRows.map(asGeneralRow),
      fuelRows: currentRows.filter((r) => r.category === 'fuel').map(asFuelRow),
      previousFuelRows: rows.filter((r) => Number(r.previousFuel) === 1).map(asFuelRow),
      maintenance: rows
        .filter((r) => Number(r.maintenance) === 1)
        .map((r) => ({ vehicleId: r.vehicleId, date: r.date as Date | null, mileage: r.mileage })),
    };
  }

  private buildFuelEfficiencyComparison(
    fuelRows: FuelExpenseRow[],
    vehicleNameMap: Map<string, string>,
    convert: FleetUnitConverter
  ): CrossVehicleData['fuelEfficiencyComparison'] {
    const monthVehicleEff = new Map<string, Map<string, EfficiencyTotals>>();
    for (const interval of efficiencyIntervals(fuelRows, convert)) {
      const month = toMonthKey(new Date(interval.date), convert.calendar);
      if (!monthVehicleEff.has(month)) monthVehicleEff.set(month, new Map());
      const vehicleMap = monthVehicleEff.get(month) as Map<string, EfficiencyTotals>;
      const totals = vehicleMap.get(interval.vehicleId) ?? emptyTotals();
      addInterval(totals, interval);
      vehicleMap.set(interval.vehicleId, totals);
    }

    return Array.from(monthVehicleEff.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-24)
      .map(([month, vehicleMap]) => ({
        month,
        vehicles: Array.from(vehicleMap.entries()).map(([vId, data]) => ({
          vehicleId: vId,
          vehicleName: vehicleNameMap.get(vId) ?? 'Unknown',
          efficiency: pooledEfficiency(data) ?? 0,
        })),
      }));
  }

  private async queryVehicleNameMap(
    userId: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[]
  ): Promise<Map<string, string>> {
    if (readable) return this.queryReadableVehicleNames(readable);
    const all = await this.queryAllVehicleNames(userId);
    if (!filter) return all;
    const picked = new Set(filter);
    return new Map([...all].filter(([id]) => picked.has(id)));
  }

  private async queryReadableVehicleNames(
    readable: readonly ReadableVehicle[]
  ): Promise<Map<string, string>> {
    const rows = await this.db
      .select({
        id: vehicles.id,
        make: vehicles.make,
        model: vehicles.model,
        year: vehicles.year,
        nickname: vehicles.nickname,
      })
      .from(vehicles)
      .where(readableVehiclesScope(readable));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const map = new Map<string, string>();
    for (const { vehicleId } of readable) {
      const r = byId.get(vehicleId);
      if (!r) continue;
      map.set(r.id, vehicleName(r));
    }
    return map;
  }

  private async queryAllVehicleNames(userId: string): Promise<Map<string, string>> {
    const now = Date.now();
    const cached = this.getCachedVehicleNames(userId, now);
    if (cached) return cached;

    const rows = await this.db
      .select({
        id: vehicles.id,
        make: vehicles.make,
        model: vehicles.model,
        year: vehicles.year,
        nickname: vehicles.nickname,
      })
      .from(vehicles)
      .where(ownedVehiclesScope(userId));
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(r.id, vehicleName(r));
    }

    this.storeVehicleNameCache(userId, map, now);
    return map;
  }

  private async queryFuelExpenses(
    userId: string,
    range?: DateRange,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[]
  ): Promise<FuelExpenseRow[]> {
    const conditions = [...ownerScope(userId, filter, readable), eq(expenses.category, 'fuel')];
    if (range) {
      conditions.push(gte(expenses.date, new Date(range.start * 1000)));
      conditions.push(lt(expenses.date, new Date(range.end * 1000)));
    }
    return this.db
      .select({
        date: expenses.date,
        mileage: expenses.mileage,
        volume: expenses.volume,
        fuelType: expenses.fuelType,
        chargerType: expenses.chargerType,
        missedFillup: expenses.missedFillup,
        expenseAmount: expenses.expenseAmount,
        vehicleId: expenses.vehicleId,
      })
      .from(expenses)
      .where(and(...conditions))
      .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id));
  }

  private async queryAllExpenses(
    userId: string,
    range?: DateRange,
    filter?: VehicleFilter,
    hideFinancials = false,
    readable?: readonly ReadableVehicle[]
  ): Promise<GeneralExpenseRow[]> {
    const conditions = ownerScope(userId, filter, readable);
    if (hideFinancials) conditions.push(hiddenFinancialsScope());
    if (range) {
      conditions.push(gte(expenses.date, new Date(range.start * 1000)));
      conditions.push(lt(expenses.date, new Date(range.end * 1000)));
    }
    return this.db
      .select({
        id: expenses.id,
        vehicleId: expenses.vehicleId,
        category: expenses.category,
        description: expenses.description,
        expenseAmount: expenses.expenseAmount,
        date: expenses.date,
        mileage: expenses.mileage,
        volume: expenses.volume,
        fuelType: expenses.fuelType,
        missedFillup: expenses.missedFillup,
      })
      .from(expenses)
      .where(and(...conditions))
      .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id));
  }

  async getFuelEfficiencyTrend(userId: string, vehicleId?: string): Promise<FuelEfficiencyPoint[]> {
    try {
      const conditions = [
        eq(expenses.userId, userId),
        eq(expenses.category, 'fuel'),
        isNotNull(expenses.mileage),
        isNotNull(expenses.volume),
      ];
      if (vehicleId) conditions.push(eq(expenses.vehicleId, vehicleId));
      const rows = await this.db
        .select({
          vehicleId: expenses.vehicleId,
          date: expenses.date,
          mileage: expenses.mileage,
          volume: expenses.volume,
          fuelType: expenses.fuelType,
          missedFillup: expenses.missedFillup,
          vehicleType: vehicles.vehicleType,
        })
        .from(expenses)
        .innerJoin(vehicles, eq(expenses.vehicleId, vehicles.id))
        .where(and(...conditions))
        .orderBy(
          asc(expenses.vehicleId),
          asc(expenses.date),
          asc(expenses.mileage),
          asc(expenses.id)
        );
      if (rows.length < 2) return [];
      const vehicleUnitsMap = await this.getAllVehicleUnits(userId);
      const points: FuelEfficiencyPoint[] = [];
      for (const [current, previous] of sameEnergyPairs(rows)) {
        const electricVehicle = current.vehicleType === 'electric';
        if (isElectricFuelType(current.fuelType) !== electricVehicle) continue;
        const scale = canonicalScale(vehicleUnitsFor(vehicleUnitsMap, current.vehicleId));
        const point = computeEfficiencyPoint(current as FuelRow, previous as FuelRow, scale);
        if (point) points.push(point);
      }
      return points;
    } catch (error) {
      logger.error('Failed to compute fuel efficiency trend', {
        userId,
        vehicleId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute fuel efficiency trend', error);
    }
  }

  async getQuickStats(
    userId: string,
    range: DateRange,
    ytdStart?: number,
    timeZone?: string
  ): Promise<QuickStatsData> {
    try {
      const vehicleRows = await this.db
        .select({
          id: vehicles.id,
        })
        .from(vehicles)
        .where(ownedVehiclesScope(userId));

      const vehicleCount = vehicleRows.length;

      const [allExpenses, fuelRows, userUnits, vehicleUnitsMap] = await Promise.all([
        this.queryAllExpenses(userId, range),
        this.queryFuelExpenses(userId, range),
        this.getUserUnits(userId),
        this.getAllVehicleUnits(userId),
      ]);

      const ytdSpending = yearToDateSpending(allExpenses, range, ytdStart);
      const convert = fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone));
      const avgEfficiency = computeAverageEfficiency(fuelRows, convert);
      const costPerDistance = fleetCostPerDistance(allExpenses, convert);

      const fleetHealthScore =
        vehicleCount > 0 ? await this.computeFleetHealthScore(vehicleRows, userId, timeZone) : 0;

      return {
        vehicleCount,
        ytdSpending,
        avgEfficiency,
        costPerDistance,
        fleetHealthScore,
        units: { ...userUnits },
      };
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error('Failed to compute quick stats', {
        userId,
        range,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute quick stats', error);
    }
  }

  private async computeFleetHealthScore(
    vehicleRows: Array<{ id: string; ownerId?: string }>,
    userId: string,
    timeZone: string | undefined,
    maintenanceRows?: Array<{ vehicleId: string; date: Date | null; mileage: number | null }>
  ): Promise<number> {
    const allMaintenance =
      maintenanceRows ??
      (await this.db
        .select({
          vehicleId: expenses.vehicleId,
          date: expenses.date,
          mileage: expenses.mileage,
        })
        .from(expenses)
        .where(
          and(
            or(
              ...vehicleRows.map((v) =>
                and(eq(expenses.vehicleId, v.id), eq(expenses.userId, v.ownerId ?? userId))
              )
            ),
            eq(expenses.category, 'maintenance')
          )
        )
        .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id)));

    const maintenanceByVehicle = new Map<
      string,
      Array<{ date: Date | null; mileage: number | null }>
    >();
    for (const row of allMaintenance) {
      let arr = maintenanceByVehicle.get(row.vehicleId);
      if (!arr) {
        arr = [];
        maintenanceByVehicle.set(row.vehicleId, arr);
      }
      arr.push({ date: row.date, mileage: row.mileage });
    }

    const owners = new Map<string, string[]>();
    for (const v of vehicleRows) {
      const owner = v.ownerId ?? userId;
      owners.set(owner, [...(owners.get(owner) ?? []), v.id]);
    }
    const coveredVehicleIds = await this.queryCoveredVehicleIdsOf(owners, timeZone);

    let totalScore = 0;
    for (const v of vehicleRows) {
      const maint = maintenanceByVehicle.get(v.id) ?? [];
      const maintenanceRegularity = computeRegularityScore(maint);
      const mileageAdherence = computeMileageScore(maint);
      const insuranceCoverage = coveredVehicleIds.has(v.id) ? 100 : 0;
      totalScore += Math.round(
        maintenanceRegularity * 0.4 + mileageAdherence * 0.35 + insuranceCoverage * 0.25
      );
    }
    return Math.round(totalScore / vehicleRows.length);
  }

  private queryCoveredVehicleIds(
    vehicleIds: string[],
    userId: string,
    timeZone: string | undefined
  ): Promise<Set<string>> {
    return this.queryCoveredVehicleIdsOf(new Map([[userId, vehicleIds]]), timeZone);
  }

  private async queryCoveredVehicleIdsOf(
    owners: ReadonlyMap<string, readonly string[]>,
    timeZone: string | undefined
  ): Promise<Set<string>> {
    const pairs = [...owners].filter(([, ids]) => ids.length > 0);
    if (pairs.length === 0) return new Set();
    const now = new Date();

    const rows = await this.db
      .select({ vehicleId: insuranceTermVehicles.vehicleId })
      .from(insuranceTermVehicles)
      .innerJoin(insuranceTerms, eq(insuranceTermVehicles.termId, insuranceTerms.id))
      .innerJoin(insurancePolicies, eq(insuranceTerms.policyId, insurancePolicies.id))
      .where(
        and(
          or(
            ...pairs.map(([ownerId, ids]) =>
              and(
                inArray(insuranceTermVehicles.vehicleId, [...ids]),
                eq(insurancePolicies.userId, ownerId)
              )
            )
          ),
          eq(insurancePolicies.isActive, true),
          termInForceAt(now, timeZone)
        )
      );

    return new Set(rows.map((r) => r.vehicleId));
  }

  async getFuelStats(
    userId: string,
    range: DateRange,
    vehicles?: string | VehicleFilter,
    timeZone?: string,
    preload?: AnalyticsPreload
  ): Promise<FuelStatsData> {
    const filter = toVehicleFilter(vehicles);
    try {
      const prevRange: DateRange = {
        start: range.start - (range.end - range.start),
        end: range.start,
      };
      const [vehicleNameMap, bothRanges, userUnits, vehicleUnitsMap] = await Promise.all([
        this.vehicleNamesOf(userId, filter, undefined, preload),
        this.queryFuelExpenses(userId, { start: prevRange.start, end: range.end }, filter),
        this.userUnitsOf(userId, preload),
        this.vehicleUnitsOf(userId, undefined, preload),
      ]);
      const startsAt = range.start * 1000;
      const fuelRows = bothRanges.filter((r) => toDate(r.date as Date).getTime() >= startsAt);
      const prevFuelRows = bothRanges.filter((r) => toDate(r.date as Date).getTime() < startsAt);
      const prevYearAgg = fuelAggregatesOf(prevFuelRows);

      const fuelRowsByVehicle = sortByVehicleThenDate(fuelRows);

      return buildFuelStatsFromData(
        fuelRows,
        fuelRowsByVehicle,
        vehicleNameMap,
        range,
        prevYearAgg,
        prevFuelRows,
        fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone))
      );
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error('Failed to compute fuel stats', {
        userId,
        range,
        vehicles,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute fuel stats', error);
    }
  }

  async getFuelAdvanced(
    userId: string,
    range: DateRange,
    vehicles?: string | VehicleFilter,
    timeZone?: string,
    hideFinancials = false
  ): Promise<FuelAdvancedData> {
    const filter = toVehicleFilter(vehicles);
    try {
      const [vehicleNameMap, fuelRows, allExpenses, userUnits, vehicleUnitsMap] = await Promise.all(
        [
          this.queryVehicleNameMap(userId, filter),
          this.queryFuelExpenses(userId, range, filter),
          this.queryAllExpenses(userId, range, filter, hideFinancials),
          this.getUserUnits(userId),
          this.getAllVehicleUnits(userId),
        ]
      );

      return buildFuelAdvancedFromData(
        fuelRows,
        sortByVehicleThenDate(fuelRows),
        allExpenses,
        vehicleNameMap,
        fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone))
      );
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error('Failed to compute fuel advanced analytics', {
        userId,
        range,
        vehicles,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute fuel advanced analytics', error);
    }
  }

  async getCrossVehicle(
    userId: string,
    range: DateRange,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<CrossVehicleData> {
    try {
      const [vehicleNameMap, window, userUnits, vehicleUnitsMap] = await Promise.all([
        this.vehicleNamesOf(userId, filter, readable, preload),
        this.queryExpenseWindow(userId, range, filter, readable, {}),
        this.userUnitsOf(userId, preload),
        this.vehicleUnitsOf(userId, readable, preload),
      ]);
      const { allExpenses, fuelRows } = window;

      const convert = fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone));

      const vehicleCosts = new Map<
        string,
        { total: number; maxMileage: number; minMileage: number }
      >();
      for (const row of allExpenses) {
        const entry = vehicleCosts.get(row.vehicleId) ?? {
          total: 0,
          maxMileage: 0,
          minMileage: Number.POSITIVE_INFINITY,
        };
        entry.total += row.expenseAmount;
        if (row.mileage != null) {
          entry.maxMileage = Math.max(entry.maxMileage, row.mileage);
          entry.minMileage = Math.min(entry.minMileage, row.mileage);
        }
        vehicleCosts.set(row.vehicleId, entry);
      }

      const vehicleCostComparison = [...vehicleNameMap.entries()].map(([vId, vName]) => {
        const data = vehicleCosts.get(vId);
        const totalCost = data?.total ?? 0;
        const rawDist =
          data && data.maxMileage > 0 && data.minMileage < Number.POSITIVE_INFINITY
            ? data.maxMileage - data.minMileage
            : 0;
        const totalDist = rawDist > 0 ? convert.distance(rawDist, vId) : 0;

        return {
          vehicleId: vId,
          vehicleName: vName,
          totalCost,
          costPerDistance: totalDist > 0 ? totalCost / totalDist : null,
        };
      });

      return {
        monthlyExpenseTrends: buildMonthlyExpenseTrends(allExpenses, convert.calendar),
        expenseByCategory: buildExpenseByCategory(allExpenses),
        vehicleCostComparison,
        fuelEfficiencyComparison: this.buildFuelEfficiencyComparison(
          fuelRows,
          vehicleNameMap,
          convert
        ),
        units: { ...userUnits },
      };
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error('Failed to compute cross-vehicle analytics', {
        userId,
        range,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute cross-vehicle analytics', error);
    }
  }

  async getFinancing(
    userId: string,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<FinancingData> {
    return this.financing.getFinancing(userId, timeZone, filter, readable, preload);
  }

  async getInsurance(
    userId: string,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<InsuranceData> {
    return this.financing.getInsurance(userId, timeZone, filter, readable, preload);
  }

  async getVehicleHealth(
    userId: string,
    vehicleId: string,
    timeZone?: string
  ): Promise<VehicleHealthData> {
    return this.vehicle.getVehicleHealth(userId, vehicleId, timeZone);
  }

  async getVehicleTCO(
    userId: string,
    vehicleId: string,
    year?: number,
    timeZone?: string,
    hideFinancials = false
  ): Promise<VehicleTCOData> {
    return this.vehicle.getVehicleTCO(userId, vehicleId, year, timeZone, hideFinancials);
  }

  async getVehicleExpenses(
    userId: string,
    vehicleId: string,
    range: DateRange,
    timeZone?: string,
    hideFinancials = false
  ): Promise<VehicleExpensesData> {
    return this.vehicle.getVehicleExpenses(userId, vehicleId, range, timeZone, hideFinancials);
  }

  private async summaryVehicles(
    userId: string,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Array<{ id: string; ownerId: string }>> {
    if (readable) return readable.map((v) => ({ id: v.vehicleId, ownerId: v.ownerId }));
    if (preload?.vehicles) {
      const picked = filter ? new Set(filter) : undefined;
      return [...preload.vehicles.values()]
        .filter((v) => v.userId === userId && (!picked || picked.has(v.id)))
        .map((v) => ({ id: v.id, ownerId: v.userId }));
    }
    return this.db
      .select({ id: vehicles.id, ownerId: vehicles.userId })
      .from(vehicles)
      .where(and(ownedVehiclesScope(userId), vehicleFilterCondition(vehicles.id, filter)));
  }

  async getSummary(
    userId: string,
    range: DateRange,
    ytdStart?: number,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<AnalyticsSummaryData> {
    try {
      const prevRange: DateRange = {
        start: range.start - (range.end - range.start),
        end: range.start,
      };

      const vehicleRows = await this.summaryVehicles(userId, filter, readable, preload);
      const [vehicleNameMap, window, userUnits, vehicleUnitsMap] = await Promise.all([
        this.vehicleNamesOf(userId, filter, readable, preload),
        this.queryExpenseWindow(userId, range, filter, readable, {
          previousFuel: prevRange,
          maintenanceOf: vehicleRows,
        }),
        this.userUnitsOf(userId, preload),
        this.vehicleUnitsOf(userId, readable, preload),
      ]);
      const { allExpenses, fuelRows, previousFuelRows: prevFuelRows } = window;
      const prevYearAgg = fuelAggregatesOf(prevFuelRows);

      const fuelRowsByVehicle = sortByVehicleThenDate(fuelRows);

      const convert = fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone));
      const avgEfficiency = computeAverageEfficiency(fuelRows, convert);
      const ytdSpending = yearToDateSpending(allExpenses, range, ytdStart);
      const fleetHealthScore =
        vehicleRows.length > 0
          ? await this.computeFleetHealthScore(vehicleRows, userId, timeZone, window.maintenance)
          : 0;

      const quickStats: QuickStatsData = {
        vehicleCount: vehicleRows.length,
        ytdSpending,
        avgEfficiency,
        costPerDistance: fleetCostPerDistance(allExpenses, convert),
        fleetHealthScore,
        units: { ...userUnits },
      };

      const fuelStats = buildFuelStatsFromData(
        fuelRows,
        fuelRowsByVehicle,
        vehicleNameMap,
        range,
        prevYearAgg,
        prevFuelRows,
        convert
      );
      const fuelAdvanced = buildFuelAdvancedFromData(
        fuelRows,
        fuelRowsByVehicle,
        allExpenses,
        vehicleNameMap,
        convert
      );

      return { quickStats, fuelStats, fuelAdvanced };
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      logger.error('Failed to compute analytics summary', {
        userId,
        range,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute analytics summary', error);
    }
  }
}
