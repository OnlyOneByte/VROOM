import { and, asc, eq, gte, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { sqlFalse } from '../../../../db/dialect';
import type { AppDb } from '../../../../db/handle';
import { expenses, vehicles } from '../../../../db/schema';
import { DatabaseError, ValidationError } from '../../../../errors';
import type { UnitPreferences } from '../../../../types';
import {
  buildExpenseByCategory,
  buildMonthlyExpenseTrends,
  computeMileageScore,
  computeRegularityScore,
  type FuelExpenseRow,
  type GeneralExpenseRow,
  sortByVehicleThenDate,
  toMonthKey,
  zonedCalendar,
} from '../../../../utils/analytics-charts';
import { logger } from '../../../../utils/logger';
import { ownedVehiclesScope, type ReadableVehicle } from '../../../../utils/vehicle-access';
import {
  addInterval,
  buildFuelAdvancedFromData,
  buildFuelStatsFromData,
  computeAverageEfficiency,
  costPerDistance,
  type EfficiencyTotals,
  efficiencyIntervals,
  emptyTotals,
  type FleetUnitConverter,
  type FuelAdvancedData,
  type FuelStatsData,
  fleetUnitConverter,
  fuelAggregatesOf,
  pooledEfficiency,
} from '../../fuel';
import { type AnalyticsPreload, type DateRange, toDate, type VehicleFilter } from '../../shared';
import { ownerScope, vehicleFilterCondition } from './vehicle-scope';

interface WindowRow extends GeneralExpenseRow {
  chargerType: string | null;
  current: number;
  previousFuel: number;
  maintenance: number;
}

type MaintenanceRow = { vehicleId: string; date: Date | null; mileage: number | null };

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

function buildFuelEfficiencyComparison(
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

export interface SummaryLookups {
  namesOf(
    userId: string,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, string>>;
  allExpenses(userId: string, range: DateRange): Promise<GeneralExpenseRow[]>;
  fuelExpenses(userId: string, range: DateRange): Promise<FuelExpenseRow[]>;
  userUnits(userId: string): Promise<UnitPreferences>;
  userUnitsOf(userId: string, preload?: AnalyticsPreload): Promise<UnitPreferences>;
  allVehicleUnits(userId: string): Promise<Map<string, UnitPreferences>>;
  vehicleUnitsOf(
    userId: string,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, UnitPreferences>>;
  coveredVehicleIdsOf(
    owners: ReadonlyMap<string, readonly string[]>,
    timeZone: string | undefined
  ): Promise<Set<string>>;
}

export class SummaryAnalytics {
  constructor(
    private readonly db: AppDb,
    private readonly lookups: SummaryLookups
  ) {}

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
        this.lookups.allExpenses(userId, range),
        this.lookups.fuelExpenses(userId, range),
        this.lookups.userUnits(userId),
        this.lookups.allVehicleUnits(userId),
      ]);

      const ytdSpending = yearToDateSpending(allExpenses, range, ytdStart);
      const convert = fleetUnitConverter(vehicleUnitsMap, userUnits, zonedCalendar(timeZone));
      const avgEfficiency = computeAverageEfficiency(fuelRows, convert);
      const fleetCostPerDistance = costPerDistance(allExpenses, convert);

      const fleetHealthScore =
        vehicleCount > 0 ? await this.computeFleetHealthScore(vehicleRows, userId, timeZone) : 0;

      return {
        vehicleCount,
        ytdSpending,
        avgEfficiency,
        costPerDistance: fleetCostPerDistance,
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
    maintenanceRows?: MaintenanceRow[]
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
    const coveredVehicleIds = await this.lookups.coveredVehicleIdsOf(owners, timeZone);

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
        this.lookups.namesOf(userId, filter, readable, preload),
        this.queryExpenseWindow(userId, range, filter, readable, {}),
        this.lookups.userUnitsOf(userId, preload),
        this.lookups.vehicleUnitsOf(userId, readable, preload),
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
        fuelEfficiencyComparison: buildFuelEfficiencyComparison(fuelRows, vehicleNameMap, convert),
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
        this.lookups.namesOf(userId, filter, readable, preload),
        this.queryExpenseWindow(userId, range, filter, readable, {
          previousFuel: prevRange,
          maintenanceOf: vehicleRows,
        }),
        this.lookups.userUnitsOf(userId, preload),
        this.lookups.vehicleUnitsOf(userId, readable, preload),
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
        costPerDistance: costPerDistance(allExpenses, convert),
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
