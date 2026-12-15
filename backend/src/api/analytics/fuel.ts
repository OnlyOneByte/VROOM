import { and, asc, eq, isNotNull, type SQL, sql } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { expenses, vehicles } from '../../db/schema';
import { ELECTRIC_FUEL_TYPES, isElectricFuelType } from '../../db/types';
import { DatabaseError, ValidationError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES, type UnitPreferences } from '../../types';
import {
  buildChargingByChargerType,
  buildCostPerDistanceChart,
  buildFillupCostByVehicle,
  buildFillupIntervals,
  buildGasPriceHistory,
  buildMaintenanceTimeline,
  buildMonthlyCostHeatmap,
  buildTotalsByVehicle,
  buildVehicleRadar,
  type Calendar,
  type CategoryAmounts,
  type ChargerTypeTotals,
  calendarParts,
  computeAverageCosts,
  computeEfficiencyPoint,
  computeMonthlySpend,
  computeMpgAndCostPerMile,
  DAY_NAMES,
  efficiencyRange,
  type FuelEfficiencyPoint,
  type FuelExpenseRow,
  type FuelRow,
  type GeneralExpenseRow,
  isChargeSession,
  isFillup,
  type MonthlyPrice,
  normalizeDate,
  type RadarUnitConverters,
  SEASON_MAP,
  sameEnergyPairs,
  sortByVehicleThenDate,
  toMonthKey,
  UTC_CALENDAR,
  weekdayOf,
  zonedCalendar,
} from '../../utils/analytics-charts';
import { maxOf, minOf } from '../../utils/calculations';
import { logger } from '../../utils/logger';
import {
  canonicalScale,
  convertDistance,
  convertEfficiency,
  convertVolume,
  type UnitScale,
} from '../../utils/unit-conversions';
import type { ReadableVehicle } from '../../utils/vehicle-access';
import { type AnalyticsPreload, type DateRange, toDate, type VehicleFilter } from './shared';

export function fuelAggregatesOf(rows: readonly FuelExpenseRow[]): FuelAggregates {
  const gasVolume = new Map<string, number>();
  const agg: FuelAggregates = {
    count: 0,
    volumeByVehicle: new Map(),
    chargeCount: 0,
    chargeEnergy: 0,
  };
  for (const r of rows) {
    const positive = r.volume != null && r.volume > 0;
    if (isElectricFuelType(r.fuelType)) {
      if (positive) agg.chargeCount++;
      agg.chargeEnergy += r.volume ?? 0;
      continue;
    }
    if (positive) agg.count++;
    gasVolume.set(r.vehicleId, (gasVolume.get(r.vehicleId) ?? 0) + (r.volume ?? 0));
  }
  for (const [vehicleId, total] of gasVolume)
    if (total > 0) agg.volumeByVehicle.set(vehicleId, total);
  return agg;
}
export interface FleetUnitConverter extends RadarUnitConverters {
  volume: (value: number, vehicleId: string) => number;
  scale: (vehicleId: string) => UnitScale;
  calendar: Calendar;
}

const identity = (value: number) => value;

type VehicleFuelTotals = ReturnType<typeof buildTotalsByVehicle>[number];

export interface EfficiencyTotals {
  distance: number;
  energy: number;
}

export const emptyTotals = (): EfficiencyTotals => ({ distance: 0, energy: 0 });

export function addInterval(totals: EfficiencyTotals, interval: EfficiencyTotals): void {
  totals.distance += interval.distance;
  totals.energy += interval.energy;
}

export function pooledEfficiency(totals: EfficiencyTotals | undefined): number | null {
  return totals && totals.energy > 0 ? totals.distance / totals.energy : null;
}
interface PeriodCounts {
  currentYear: number;
  previousYear: number;
  currentMonth: number;
  previousMonth: number;
}

export interface FuelAggregates {
  count: number;
  volumeByVehicle: Map<string, number>;
  chargeCount: number;
  chargeEnergy: number;
}

export interface FuelStatsData {
  fillups: {
    currentYear: number;
    previousYear: number;
    currentMonth: number;
    previousMonth: number;
  };
  volume: {
    currentYear: number;
    previousYear: number;
    currentMonth: number;
    previousMonth: number;
  };
  fuelConsumption: {
    avgEfficiency: number | null;
    bestEfficiency: number | null;
    worstEfficiency: number | null;
  };
  fillupDetails: {
    avgVolume: number | null;
    minVolume: number | null;
    maxVolume: number | null;
  };
  averageCost: {
    perFillup: number | null;
    bestCostPerDistance: number | null;
    worstCostPerDistance: number | null;
    avgCostPerDay: number | null;
    costPerDistance: number | null;
  };
  monthlySpend: { months: number; fuel: number | null; charging: number | null } | null;
  previous: {
    costPerDistance: number | null;
    monthlySpend: { months: number; fuel: number | null; charging: number | null } | null;
    avgEfficiency: number | null;
    chargeAvgEfficiency: number | null;
  };
  distance: {
    totalDistance: number;
    avgPerDay: number | null;
    avgPerMonth: number | null;
  };
  monthlyConsumption: Array<{ month: string; efficiency: number | null; volume: number }>;
  gasPriceHistory: MonthlyPrice[];
  fillupsByVehicle: VehicleFuelTotals[];
  chargingByVehicle: VehicleFuelTotals[];
  fillupCostByVehicle: Array<{
    month: string;
    vehicleId: string;
    vehicleName: string;
    avgCost: number;
  }>;
  odometerProgression: Array<{
    month: string;
    vehicleId: string;
    vehicleName: string;
    mileage: number;
  }>;
  charging: {
    sessions: PeriodCounts;
    energy: PeriodCounts;
    efficiency: {
      avgEfficiency: number | null;
      bestEfficiency: number | null;
      worstEfficiency: number | null;
    };
    sessionDetails: {
      avgEnergy: number | null;
      minEnergy: number | null;
      maxEnergy: number | null;
    };
    averageCost: { perSession: number | null; perEnergyUnit: number | null };
    priceHistory: MonthlyPrice[];
    byChargerType: ChargerTypeTotals[];
  };
  costPerDistance: Array<{
    month: string;
    vehicleId: string;
    vehicleName: string;
    costPerDistance: number;
  }>;
}

export interface FuelAdvancedData {
  maintenanceTimeline: Array<{
    vehicleId: string;
    vehicleName: string;
    service: string;
    lastServiceDate: string;
    nextDueDate: string;
    daysRemaining: number;
    status: 'good' | 'warning' | 'overdue';
  }>;
  seasonalEfficiency: Array<{ season: string; avgEfficiency: number; fillupCount: number }>;
  vehicleRadar: Array<{
    vehicleId: string;
    vehicleName: string;
    fuelEfficiency: number | null;
    fuelEfficiencyValue: number | null;
    maintenanceCost: number;
    reliability: number;
    annualCost: number;
    mileage: number;
  }>;
  dayOfWeekPatterns: Array<{
    day: string;
    fillupCount: number;
    avgCost: number;
    avgVolume: number;
  }>;
  monthlyCostHeatmap: Array<{ month: string } & CategoryAmounts>;
  fillupIntervals: Array<{ intervalLabel: string; count: number }>;
}
function allVehiclesMatchUnits(
  vehicleUnitsMap: Map<string, UnitPreferences>,
  target: UnitPreferences
): boolean {
  for (const units of vehicleUnitsMap.values()) {
    if (
      units.distanceUnit !== target.distanceUnit ||
      units.volumeUnit !== target.volumeUnit ||
      units.chargeUnit !== target.chargeUnit
    ) {
      return false;
    }
  }
  return true;
}

export function vehicleUnitsFor(
  vehicleUnitsMap: Map<string, UnitPreferences>,
  vehicleId: string
): UnitPreferences {
  return vehicleUnitsMap.get(vehicleId) ?? { ...DEFAULT_UNIT_PREFERENCES };
}

export function fleetUnitConverter(
  vehicleUnitsMap: Map<string, UnitPreferences>,
  userUnits: UnitPreferences,
  calendar: Calendar = UTC_CALENDAR
): FleetUnitConverter {
  const scale = (vehicleId: string) => canonicalScale(vehicleUnitsFor(vehicleUnitsMap, vehicleId));
  if (allVehiclesMatchUnits(vehicleUnitsMap, userUnits)) {
    return { efficiency: identity, distance: identity, volume: identity, scale, calendar };
  }
  return {
    scale,
    calendar,
    efficiency: (value, vehicleId) => {
      const v = vehicleUnitsFor(vehicleUnitsMap, vehicleId);
      return convertEfficiency(
        value,
        v.distanceUnit,
        v.volumeUnit,
        userUnits.distanceUnit,
        userUnits.volumeUnit
      );
    },
    distance: (value, vehicleId) => {
      const v = vehicleUnitsFor(vehicleUnitsMap, vehicleId);
      return convertDistance(value, v.distanceUnit, userUnits.distanceUnit);
    },
    volume: (value, vehicleId) => {
      const v = vehicleUnitsFor(vehicleUnitsMap, vehicleId);
      return convertVolume(value, v.volumeUnit, userUnits.volumeUnit);
    },
  };
}

function rowVolume(row: FuelExpenseRow, convert: FleetUnitConverter): number {
  return isFillup(row) ? convert.volume(row.volume as number, row.vehicleId) : 0;
}

export function* efficiencyIntervals(
  fuelRows: FuelExpenseRow[],
  convert: FleetUnitConverter,
  electric = false
): Generator<EfficiencyTotals & { vehicleId: string; date: string }> {
  for (const [current, previous] of sameEnergyPairs(fuelRows)) {
    if (isChargeSession(current) !== electric) continue;
    const vehicleId = current.vehicleId;
    const point = computeEfficiencyPoint(current, previous, convert.scale(vehicleId));
    if (!point) continue;
    const volume = current.volume as number;
    yield {
      vehicleId,
      date: point.date,
      distance: convert.distance(
        (current.mileage as number) - (previous.mileage as number),
        vehicleId
      ),
      energy: electric ? volume : convert.volume(volume, vehicleId),
    };
  }
}

export function computeAverageEfficiency(
  fuelRows: FuelExpenseRow[],
  convert: FleetUnitConverter,
  electric = false
): number | null {
  const totals = emptyTotals();
  for (const interval of efficiencyIntervals(fuelRows, convert, electric)) {
    addInterval(totals, interval);
  }
  return pooledEfficiency(totals);
}

export function costPerDistance(
  rows: Array<{ vehicleId: string; mileage: number | null; expenseAmount: number }>,
  convert: FleetUnitConverter,
  distanceRows: Array<{ vehicleId: string; mileage: number | null }> = rows
): number | null {
  const distances = distanceByVehicle(distanceRows, convert);
  let distance = 0;
  for (const d of distances.values()) distance += d;
  if (distance <= 0) return null;
  const spend = rows.reduce(
    (sum, r) => (distances.has(r.vehicleId) && r.expenseAmount > 0 ? sum + r.expenseAmount : sum),
    0
  );
  return spend / distance;
}

function distanceByVehicle(
  rows: Array<{ vehicleId: string; mileage: number | null }>,
  convert: FleetUnitConverter
): Map<string, number> {
  const vehicleMileages = new Map<string, number[]>();
  for (const row of rows) {
    if (row.mileage == null) continue;
    const arr = vehicleMileages.get(row.vehicleId) ?? [];
    arr.push(row.mileage);
    vehicleMileages.set(row.vehicleId, arr);
  }
  const distances = new Map<string, number>();
  for (const [vId, mileages] of vehicleMileages) {
    if (mileages.length < 2) continue;
    const distance = maxOf(mileages) - minOf(mileages);
    if (distance > 0) distances.set(vId, convert.distance(distance, vId));
  }
  return distances;
}

function computeTotalDistance(
  rows: Array<{ vehicleId: string; mileage: number | null }>,
  convert: FleetUnitConverter
): number {
  let total = 0;
  for (const d of distanceByVehicle(rows, convert).values()) total += d;
  return total;
}

function buildMonthlyConsumption(
  rows: FuelExpenseRow[],
  convert: FleetUnitConverter
): Array<{ month: string; efficiency: number | null; volume: number }> {
  const map = new Map<string, { efficiency: EfficiencyTotals; volume: number }>();

  for (const row of rows) {
    const d = normalizeDate(row.date);
    if (!d) continue;
    const key = toMonthKey(d, convert.calendar);
    const entry = map.get(key) ?? { efficiency: emptyTotals(), volume: 0 };
    entry.volume += rowVolume(row, convert);
    map.set(key, entry);
  }

  for (const interval of efficiencyIntervals(rows, convert)) {
    const entry = map.get(toMonthKey(new Date(interval.date), convert.calendar));
    if (entry) addInterval(entry.efficiency, interval);
  }

  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-12)
    .map(([month, data]) => ({
      month,
      efficiency: pooledEfficiency(data.efficiency),
      volume: data.volume,
    }));
}

function buildSeasonalEfficiency(
  fuelRows: FuelExpenseRow[],
  convert: FleetUnitConverter
): Array<{ season: string; avgEfficiency: number; fillupCount: number }> {
  const seasonData = new Map<string, { efficiency: EfficiencyTotals; fillupCount: number }>();

  for (const row of fuelRows) {
    const d = normalizeDate(row.date);
    if (!d) continue;
    if (!isFillup(row)) continue;
    const season = SEASON_MAP[calendarParts(d, convert.calendar).month] ?? 'Winter';
    const entry = seasonData.get(season) ?? { efficiency: emptyTotals(), fillupCount: 0 };
    entry.fillupCount++;
    seasonData.set(season, entry);
  }

  for (const interval of efficiencyIntervals(fuelRows, convert)) {
    const month = calendarParts(new Date(interval.date), convert.calendar).month;
    const entry = seasonData.get(SEASON_MAP[month] ?? 'Winter');
    if (entry) addInterval(entry.efficiency, interval);
  }

  return ['Winter', 'Spring', 'Summer', 'Fall'].map((season) => {
    const data = seasonData.get(season);
    return {
      season,
      avgEfficiency: pooledEfficiency(data?.efficiency) ?? 0,
      fillupCount: data?.fillupCount ?? 0,
    };
  });
}

function buildDayOfWeekPatterns(
  fuelRows: FuelExpenseRow[],
  convert: FleetUnitConverter
): Array<{ day: string; fillupCount: number; avgCost: number; avgVolume: number }> {
  const dayData = new Map<string, { count: number; totalCost: number; totalVolume: number }>();

  for (const row of fuelRows) {
    const d = normalizeDate(row.date);
    if (!d) continue;
    if (!isFillup(row)) continue;
    const dayName = DAY_NAMES[weekdayOf(d, convert.calendar)] ?? 'Sunday';
    const entry = dayData.get(dayName) ?? { count: 0, totalCost: 0, totalVolume: 0 };
    entry.count++;
    entry.totalCost += row.expenseAmount;
    entry.totalVolume += rowVolume(row, convert);
    dayData.set(dayName, entry);
  }

  return [...DAY_NAMES].map((day) => {
    const data = dayData.get(day);
    return {
      day,
      fillupCount: data?.count ?? 0,
      avgCost: data && data.count > 0 ? data.totalCost / data.count : 0,
      avgVolume: data && data.count > 0 ? data.totalVolume / data.count : 0,
    };
  });
}
function buildOdometerProgression(
  fuelRows: FuelExpenseRow[],
  vehicleNameMap: Map<string, string>,
  calendar: Calendar
): Array<{ month: string; vehicleId: string; vehicleName: string; mileage: number }> {
  const map = new Map<string, { mileage: number }>();
  for (const row of fuelRows) {
    if (row.mileage == null || !row.date) continue;
    const d = toDate(row.date);
    const key = `${toMonthKey(d, calendar)}|${row.vehicleId}`;
    const existing = map.get(key);
    if (!existing || row.mileage > existing.mileage) {
      map.set(key, { mileage: row.mileage });
    }
  }
  return Array.from(map.entries())
    .map(([key, data]) => {
      const [month, vId] = key.split('|') as [string, string];
      return {
        month,
        vehicleId: vId,
        vehicleName: vehicleNameMap.get(vId) ?? 'Unknown',
        mileage: data.mileage,
      };
    })
    .sort((a, b) => a.month.localeCompare(b.month))
    .slice(-120);
}
export function buildFuelStatsFromData(
  fuelRows: FuelExpenseRow[],
  fuelRowsByVehicle: FuelExpenseRow[],
  vehicleNameMap: Map<string, string>,
  range: DateRange,
  prevYearAgg: FuelAggregates,
  prevFuelRows: FuelExpenseRow[],
  convert: FleetUnitConverter
): FuelStatsData {
  const now = new Date();
  const { month: currentMonth, year: currentYear } = calendarParts(now, convert.calendar);
  const rangeStartDate = new Date(range.start * 1000);
  const rangeEndDate = new Date(range.end * 1000);

  const currentYearFillups = fuelRows.filter(isFillup).length;
  const previousYearFillups = prevYearAgg.count;
  const prevMonth = currentMonth === 0 ? 11 : currentMonth - 1;
  const prevMonthYear = currentMonth === 0 ? currentYear - 1 : currentYear;
  const inCurrentMonth = (r: FuelExpenseRow) => {
    const d = toDate(r.date ?? 0);
    const p = calendarParts(d, convert.calendar);
    return p.month === currentMonth && p.year === currentYear;
  };
  const inPrevMonth = (r: FuelExpenseRow) => {
    const d = toDate(r.date ?? 0);
    const p = calendarParts(d, convert.calendar);
    return p.month === prevMonth && p.year === prevMonthYear;
  };
  const currentMonthFillups = fuelRows.filter((r) => isFillup(r) && inCurrentMonth(r)).length;
  const prevMonthFillups = fuelRows.filter((r) => isFillup(r) && inPrevMonth(r)).length;

  const sumGallons = (rows: FuelExpenseRow[]) =>
    rows.reduce((s, r) => s + rowVolume(r, convert), 0);
  const currentYearGallons = sumGallons(fuelRows);
  const previousYearGallons = [...prevYearAgg.volumeByVehicle.entries()].reduce(
    (s, [vId, vol]) => s + convert.volume(vol, vId),
    0
  );
  const currentMonthGallons = sumGallons(fuelRows.filter(inCurrentMonth));
  const prevMonthGallons = sumGallons(fuelRows.filter(inPrevMonth));

  const { mpgValues, costPerMileValues } = computeMpgAndCostPerMile(fuelRowsByVehicle, convert);
  const fuelConsumption = {
    ...efficiencyRange(mpgValues),
    avgEfficiency: computeAverageEfficiency(fuelRowsByVehicle, convert),
  };

  const volumes = fuelRows.filter(isFillup).map((r) => rowVolume(r, convert));
  const fillupDetails = {
    avgVolume: volumes.length > 0 ? volumes.reduce((a, b) => a + b, 0) / volumes.length : null,
    minVolume: volumes.length > 0 ? minOf(volumes) : null,
    maxVolume: volumes.length > 0 ? maxOf(volumes) : null,
  };

  const averageCost = {
    ...computeAverageCosts(fuelRows, costPerMileValues, rangeStartDate, rangeEndDate, now),
    costPerDistance: costPerDistance(fuelRows, convert),
  };

  const totalDistance = computeTotalDistance(fuelRows, convert);
  const daysSoFar = Math.max(
    1,
    Math.ceil(
      (Math.min(now.getTime(), rangeEndDate.getTime()) - rangeStartDate.getTime()) / 86400000
    )
  );
  const distance = {
    totalDistance,
    avgPerDay: totalDistance > 0 ? totalDistance / daysSoFar : null,
    avgPerMonth: totalDistance > 0 ? totalDistance / Math.max(1, Math.ceil(daysSoFar / 30)) : null,
  };

  return {
    fillups: {
      currentYear: currentYearFillups,
      previousYear: previousYearFillups,
      currentMonth: currentMonthFillups,
      previousMonth: prevMonthFillups,
    },
    volume: {
      currentYear: currentYearGallons,
      previousYear: previousYearGallons,
      currentMonth: currentMonthGallons,
      previousMonth: prevMonthGallons,
    },
    fuelConsumption,
    fillupDetails,
    averageCost,
    monthlySpend: computeMonthlySpend(
      fuelRows,
      new Date(Math.min(now.getTime(), rangeEndDate.getTime()))
    ),
    previous: previousWindowStats(prevFuelRows, rangeStartDate, convert),
    distance,
    monthlyConsumption: buildMonthlyConsumption(fuelRowsByVehicle, convert),
    gasPriceHistory: buildGasPriceHistory(fuelRows, isFillup, convert.volume, convert.calendar),
    fillupsByVehicle: buildTotalsByVehicle(fuelRows, vehicleNameMap, isFillup, convert.volume),
    chargingByVehicle: buildTotalsByVehicle(fuelRows, vehicleNameMap, isChargeSession),
    fillupCostByVehicle: buildFillupCostByVehicle(fuelRows, vehicleNameMap, convert.calendar),
    odometerProgression: buildOdometerProgression(fuelRows, vehicleNameMap, convert.calendar),
    costPerDistance: buildCostPerDistanceChart(fuelRowsByVehicle, vehicleNameMap, convert),
    charging: buildChargingStats(fuelRows, fuelRowsByVehicle, prevYearAgg, convert, {
      inCurrentMonth,
      inPrevMonth,
    }),
  };
}

function previousWindowStats(
  prevFuelRows: FuelExpenseRow[],
  prevEnd: Date,
  convert: FleetUnitConverter
): FuelStatsData['previous'] {
  const byVehicle = sortByVehicleThenDate(prevFuelRows);
  return {
    costPerDistance: costPerDistance(prevFuelRows, convert),
    monthlySpend: computeMonthlySpend(prevFuelRows, prevEnd),
    avgEfficiency: computeAverageEfficiency(byVehicle, convert),
    chargeAvgEfficiency: computeAverageEfficiency(byVehicle, convert, true),
  };
}

function buildChargingStats(
  fuelRows: FuelExpenseRow[],
  fuelRowsByVehicle: FuelExpenseRow[],
  prevYearAgg: FuelAggregates,
  convert: FleetUnitConverter,
  months: {
    inCurrentMonth: (r: FuelExpenseRow) => boolean;
    inPrevMonth: (r: FuelExpenseRow) => boolean;
  }
): FuelStatsData['charging'] {
  const sessions = fuelRows.filter(isChargeSession);
  const energyOf = (rows: FuelExpenseRow[]) => rows.reduce((s, r) => s + (r.volume ?? 0), 0);
  const totalEnergy = energyOf(sessions);
  const totalCost = sessions.reduce((s, r) => s + r.expenseAmount, 0);

  const efficiencyValues = Array.from(
    efficiencyIntervals(fuelRowsByVehicle, convert, true),
    (interval) => interval.distance / interval.energy
  );

  return {
    sessions: {
      currentYear: sessions.length,
      previousYear: prevYearAgg.chargeCount,
      currentMonth: sessions.filter(months.inCurrentMonth).length,
      previousMonth: sessions.filter(months.inPrevMonth).length,
    },
    energy: {
      currentYear: totalEnergy,
      previousYear: prevYearAgg.chargeEnergy,
      currentMonth: energyOf(sessions.filter(months.inCurrentMonth)),
      previousMonth: energyOf(sessions.filter(months.inPrevMonth)),
    },
    efficiency: {
      ...efficiencyRange(efficiencyValues),
      avgEfficiency: computeAverageEfficiency(fuelRowsByVehicle, convert, true),
    },
    sessionDetails: {
      avgEnergy: sessions.length > 0 ? totalEnergy / sessions.length : null,
      minEnergy: sessions.length > 0 ? minOf(sessions.map((r) => r.volume as number)) : null,
      maxEnergy: sessions.length > 0 ? maxOf(sessions.map((r) => r.volume as number)) : null,
    },
    averageCost: {
      perSession: sessions.length > 0 ? totalCost / sessions.length : null,
      perEnergyUnit: totalEnergy > 0 ? totalCost / totalEnergy : null,
    },
    priceHistory: buildGasPriceHistory(
      fuelRows,
      isChargeSession,
      (value) => value,
      convert.calendar
    ),
    byChargerType: buildChargingByChargerType(sessions),
  };
}
export function buildFuelAdvancedFromData(
  fuelRows: FuelExpenseRow[],
  fuelRowsByVehicle: FuelExpenseRow[],
  allExpenses: GeneralExpenseRow[],
  vehicleNameMap: Map<string, string>,
  convert: FleetUnitConverter
): FuelAdvancedData {
  const maintenanceRows = allExpenses.filter((e) => e.category === 'maintenance');
  return {
    maintenanceTimeline: buildMaintenanceTimeline(maintenanceRows, new Date(), vehicleNameMap),
    seasonalEfficiency: buildSeasonalEfficiency(fuelRowsByVehicle, convert),
    vehicleRadar: buildVehicleRadar(allExpenses, fuelRowsByVehicle, vehicleNameMap, convert),
    dayOfWeekPatterns: buildDayOfWeekPatterns(fuelRows, convert),
    monthlyCostHeatmap: buildMonthlyCostHeatmap(allExpenses, convert.calendar),
    fillupIntervals: buildFillupIntervals(fuelRows),
  };
}

function toVehicleFilter(vehicles: string | VehicleFilter): VehicleFilter {
  return typeof vehicles === 'string' ? [vehicles] : vehicles;
}

function fromLastFillupBefore(userId: string, vehicleId: string | undefined, since: number): SQL {
  const electric = sql.join(
    ELECTRIC_FUEL_TYPES.map((t) => sql`${t}`),
    sql`, `
  );
  const car = vehicleId ? sql`AND p.vehicle_id = ${vehicleId}` : sql``;
  return sql`${expenses.date} >= COALESCE((
    SELECT MIN(b.d) FROM (
      SELECT MAX(p.date) AS d FROM expenses p
      WHERE p.user_id = ${userId} AND p.category = 'fuel' AND p.mileage IS NOT NULL
        AND p.volume IS NOT NULL ${car} AND p.date < ${since}
      GROUP BY p.vehicle_id, CASE WHEN p.fuel_type IN (${electric}) THEN 1 ELSE 0 END
    ) b
  ), ${since})`;
}

export interface FuelLookups {
  namesOf(
    userId: string,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, string>>;
  fuelExpenses(userId: string, range: DateRange, filter: VehicleFilter): Promise<FuelExpenseRow[]>;
  allExpenses(
    userId: string,
    range: DateRange,
    filter: VehicleFilter,
    hideFinancials: boolean
  ): Promise<GeneralExpenseRow[]>;
  userUnitsOf(userId: string, preload?: AnalyticsPreload): Promise<UnitPreferences>;
  allVehicleUnits(userId: string): Promise<Map<string, UnitPreferences>>;
  vehicleUnitsOf(
    userId: string,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, UnitPreferences>>;
}

export class FuelAnalytics {
  constructor(
    private readonly db: AsyncAppDatabase,
    private readonly lookups: FuelLookups
  ) {}

  async getFuelEfficiencyTrend(
    userId: string,
    vehicleId?: string,
    since?: number
  ): Promise<FuelEfficiencyPoint[]> {
    try {
      const conditions = [
        eq(expenses.userId, userId),
        eq(expenses.category, 'fuel'),
        isNotNull(expenses.mileage),
        isNotNull(expenses.volume),
      ];
      if (vehicleId) conditions.push(eq(expenses.vehicleId, vehicleId));
      if (since !== undefined) conditions.push(fromLastFillupBefore(userId, vehicleId, since));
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
      const vehicleUnitsMap = await this.lookups.allVehicleUnits(userId);
      const points: FuelEfficiencyPoint[] = [];
      const sinceMs = since === undefined ? null : since * 1000;
      for (const [current, previous] of sameEnergyPairs(rows)) {
        if (sinceMs !== null && current.date.getTime() < sinceMs) continue;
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
        this.lookups.namesOf(userId, filter, undefined, preload),
        this.lookups.fuelExpenses(userId, { start: prevRange.start, end: range.end }, filter),
        this.lookups.userUnitsOf(userId, preload),
        this.lookups.vehicleUnitsOf(userId, undefined, preload),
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
    hideFinancials = false,
    preload?: AnalyticsPreload
  ): Promise<FuelAdvancedData> {
    const filter = toVehicleFilter(vehicles);
    try {
      const [vehicleNameMap, fuelRows, allExpenses, userUnits, vehicleUnitsMap] = await Promise.all(
        [
          this.lookups.namesOf(userId, filter, undefined, preload),
          this.lookups.fuelExpenses(userId, range, filter),
          this.lookups.allExpenses(userId, range, filter, hideFinancials),
          this.lookups.userUnitsOf(userId, preload),
          this.lookups.vehicleUnitsOf(userId, undefined, preload),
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
}
