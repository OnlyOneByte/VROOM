import { and, asc, eq, gte, lt } from 'drizzle-orm';
import type { AppDb } from '../../db/handle';
import { expenses, type Vehicle, vehicles } from '../../db/schema';
import type { ExpenseCategory } from '../../db/types';
import { DatabaseError } from '../../errors';
import type { UnitPreferences } from '../../types';
import {
  buildFuelEfficiencyAndCost,
  buildVehicleExpenseBreakdown,
  buildVehicleMaintenanceCosts,
  type Calendar,
  calendarParts,
  computeMileageScore,
  computeRegularityScore,
  type GeneralExpenseRow,
  UTC_CALENDAR,
  zonedCalendar,
} from '../../utils/analytics-charts';
import { maxOf, minOf } from '../../utils/calculations';
import { logger } from '../../utils/logger';
import { canonicalScale } from '../../utils/unit-conversions';
import { hiddenFinancialsScope, ownedVehiclesScope } from '../../utils/vehicle-access';
import { vehicleUnitsFor } from './fuel';
import { type DateRange, monthsBetween, toDate, type VehicleFilter } from './shared';

export type TcoBucket =
  | 'financingInterest'
  | 'insuranceCost'
  | 'fuelCost'
  | 'maintenanceCost'
  | 'otherCosts';

const TCO_BUCKET_BY_CATEGORY: Record<ExpenseCategory, TcoBucket> = {
  fuel: 'fuelCost',
  maintenance: 'maintenanceCost',
  financial: 'otherCosts',
  regulatory: 'otherCosts',
  enhancement: 'otherCosts',
  misc: 'otherCosts',
};

const TCO_BUCKET_BY_FINANCIAL_SOURCE: Partial<Record<string, TcoBucket>> = {
  financing: 'financingInterest',
  insurance_term: 'insuranceCost',
};

export function tcoBucket(category: string, sourceType: string | null): TcoBucket {
  if (
    category === 'financial' &&
    sourceType &&
    Object.hasOwn(TCO_BUCKET_BY_FINANCIAL_SOURCE, sourceType)
  ) {
    return TCO_BUCKET_BY_FINANCIAL_SOURCE[sourceType] ?? 'otherCosts';
  }
  return Object.hasOwn(TCO_BUCKET_BY_CATEGORY, category)
    ? TCO_BUCKET_BY_CATEGORY[category as ExpenseCategory]
    : 'otherCosts';
}

export function monthsOwnedInYear(
  ownershipStart: Date,
  now: Date,
  year: number,
  calendar: Calendar = UTC_CALENDAR
): number {
  const start = calendarParts(ownershipStart, calendar);
  const end = calendarParts(now, calendar);
  const yearStartMonth = start.year < year ? 0 : start.month;
  const yearEndMonth = end.year > year ? 11 : end.month;
  if (start.year > year || end.year < year) return 0;
  return Math.max(0, yearEndMonth - yearStartMonth + 1);
}

export function calendarYearRange(
  year: number,
  calendar: Calendar = UTC_CALENDAR
): { start: Date; end: Date } {
  return { start: calendar.yearStart(year), end: calendar.yearStart(year + 1) };
}

export interface VehicleHealthData {
  vehicleId: string;
  vehicleName: string;
  overallScore: number;
  maintenanceRegularity: number;
  mileageIntervalAdherence: number;
  insuranceCoverage: number;
}

export interface VehicleTCOData {
  vehicleId: string;
  vehicleName: string;
  purchasePrice: number | null;
  salePrice: number | null;
  financingInterest: number;
  insuranceCost: number;
  fuelCost: number;
  maintenanceCost: number;
  otherCosts: number;
  totalCost: number;
  ownershipMonths: number;
  totalDistance: number;
  costPerDistance: number | null;
  costPerMonth: number;
}

interface OwnershipRow {
  purchasePrice: number | null;
  purchaseDate: Date | null;
  salePrice: number | null;
  soldAt: Date | null;
  archivedAt: Date | null;
}

function tcoOwnership(row: OwnershipRow | undefined, hideFinancials: boolean) {
  const shown = (value: number | null | undefined) => (hideFinancials ? null : (value ?? null));
  const soldAt = row?.archivedAt ? row.soldAt : null;
  const endedAt = soldAt ?? row?.archivedAt;
  const ownershipEnd = endedAt ? toDate(endedAt) : new Date();
  return {
    purchasePrice: shown(row?.purchasePrice),
    salePrice: soldAt ? shown(row?.salePrice) : null,
    ownershipStart: row?.purchaseDate ? toDate(row.purchaseDate) : ownershipEnd,
    ownershipEnd,
  };
}

export interface VehicleExpensesData {
  maintenanceCosts: Array<{ month: string; cost: number }>;
  fuelEfficiencyAndCost: Array<{ month: string; efficiency: number | null; cost: number }>;
  expenseBreakdown: Array<{ category: string; amount: number }>;
}

export interface VehicleLookups {
  nameMap(userId: string, filter: VehicleFilter, known?: Vehicle): Promise<Map<string, string>>;
  coveredVehicleIds(
    vehicleIds: string[],
    userId: string,
    timeZone: string | undefined
  ): Promise<Set<string>>;
  allExpenses(
    userId: string,
    range: DateRange | undefined,
    filter: VehicleFilter,
    hideFinancials: boolean
  ): Promise<GeneralExpenseRow[]>;
  allVehicleUnits(userId: string): Promise<Map<string, UnitPreferences>>;
}

export class VehicleAnalytics {
  constructor(
    private readonly db: AppDb,
    private readonly lookups: VehicleLookups
  ) {}

  private async vehicleNameOf(userId: string, vehicleId: string, known?: Vehicle) {
    const owned = known?.id === vehicleId && known.userId === userId ? known : undefined;
    const names = await this.lookups.nameMap(userId, [vehicleId], owned);
    return names.get(vehicleId) ?? 'Unknown';
  }

  private async ownershipOf(
    userId: string,
    vehicleId: string,
    known?: Vehicle
  ): Promise<OwnershipRow | undefined> {
    if (known?.id === vehicleId && known.userId === userId) return known;
    const rows = await this.db
      .select({
        purchasePrice: vehicles.purchasePrice,
        purchaseDate: vehicles.purchaseDate,
        salePrice: vehicles.salePrice,
        soldAt: vehicles.soldAt,
        archivedAt: vehicles.archivedAt,
      })
      .from(vehicles)
      .where(and(eq(vehicles.id, vehicleId), ownedVehiclesScope(userId)))
      .limit(1);
    return rows[0];
  }

  private categorizeTCOExpenses(
    rows: Array<{
      category: string;
      expenseAmount: number;
      sourceType: string | null;
    }>
  ): Record<TcoBucket, number> {
    const totals: Record<TcoBucket, number> = {
      financingInterest: 0,
      insuranceCost: 0,
      fuelCost: 0,
      maintenanceCost: 0,
      otherCosts: 0,
    };
    for (const row of rows) totals[tcoBucket(row.category, row.sourceType)] += row.expenseAmount;
    return totals;
  }

  private computeTCOTotal(
    costs: {
      financingInterest: number;
      insuranceCost: number;
      fuelCost: number;
      maintenanceCost: number;
      otherCosts: number;
    },
    purchasePrice: number | null,
    year?: number,
    salePrice: number | null = null
  ): { totalCost: number; countedFinancingInterest: number } {
    const purchaseInTotal = year ? 0 : (purchasePrice ?? 0);
    const resaleInTotal = purchaseInTotal > 0 ? (salePrice ?? 0) : 0;
    const countedFinancingInterest = purchaseInTotal > 0 ? 0 : costs.financingInterest;
    const totalCost =
      purchaseInTotal -
      resaleInTotal +
      countedFinancingInterest +
      costs.insuranceCost +
      costs.fuelCost +
      costs.maintenanceCost +
      costs.otherCosts;
    return { totalCost, countedFinancingInterest };
  }

  async getVehicleHealth(
    userId: string,
    vehicleId: string,
    timeZone?: string,
    known?: Vehicle
  ): Promise<VehicleHealthData> {
    try {
      const [vehicleName, maintenanceRows] = await Promise.all([
        this.vehicleNameOf(userId, vehicleId, known),
        this.db
          .select({ date: expenses.date, mileage: expenses.mileage })
          .from(expenses)
          .where(and(eq(expenses.vehicleId, vehicleId), eq(expenses.category, 'maintenance')))
          .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id)),
      ]);

      const coveredVehicleIds = await this.lookups.coveredVehicleIds([vehicleId], userId, timeZone);
      const insuranceCoverage = coveredVehicleIds.has(vehicleId) ? 100 : 0;

      const maintenanceRegularity = computeRegularityScore(maintenanceRows);
      const mileageIntervalAdherence = computeMileageScore(maintenanceRows);
      const overallScore = Math.round(
        maintenanceRegularity * 0.4 + mileageIntervalAdherence * 0.35 + insuranceCoverage * 0.25
      );

      return {
        vehicleId,
        vehicleName,
        overallScore,
        maintenanceRegularity,
        mileageIntervalAdherence,
        insuranceCoverage,
      };
    } catch (error) {
      logger.error('Failed to compute vehicle health', {
        userId,
        vehicleId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute vehicle health', error);
    }
  }

  async getVehicleTCO(
    userId: string,
    vehicleId: string,
    year?: number,
    timeZone?: string,
    hideFinancials = false,
    known?: Vehicle
  ): Promise<VehicleTCOData> {
    const calendar = zonedCalendar(timeZone);
    try {
      const [vehicleName, ownership] = await Promise.all([
        this.vehicleNameOf(userId, vehicleId, known),
        this.ownershipOf(userId, vehicleId, known),
      ]);
      const { purchasePrice, salePrice, ownershipStart, ownershipEnd } = tcoOwnership(
        ownership,
        hideFinancials
      );

      const conditions = [eq(expenses.vehicleId, vehicleId), ownedVehiclesScope(userId)];
      if (hideFinancials) conditions.push(hiddenFinancialsScope());
      if (year) {
        const { start: yearStart, end: yearEnd } = calendarYearRange(year, calendar);
        conditions.push(gte(expenses.date, yearStart));
        conditions.push(lt(expenses.date, yearEnd));
      }
      const detailedExpenses = await this.db
        .select({
          category: expenses.category,
          expenseAmount: expenses.expenseAmount,
          sourceType: expenses.sourceType,
          mileage: expenses.mileage,
        })
        .from(expenses)
        .innerJoin(vehicles, eq(expenses.vehicleId, vehicles.id))
        .where(and(...conditions))
        .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id));

      const costs = this.categorizeTCOExpenses(detailedExpenses);
      const { totalCost, countedFinancingInterest } = this.computeTCOTotal(
        costs,
        purchasePrice,
        year,
        salePrice
      );

      const ownershipMonths = year
        ? Math.max(1, monthsOwnedInYear(ownershipStart, ownershipEnd, year, calendar))
        : Math.max(1, monthsBetween(ownershipStart, ownershipEnd, calendar));
      const mileages = detailedExpenses
        .filter((r) => r.mileage != null)
        .map((r) => r.mileage as number);
      const totalDistance = mileages.length >= 2 ? maxOf(mileages) - minOf(mileages) : 0;

      return {
        vehicleId,
        vehicleName,
        purchasePrice,
        salePrice,
        ...costs,
        financingInterest: countedFinancingInterest,
        totalCost,
        ownershipMonths,
        totalDistance,
        costPerDistance: totalDistance > 0 ? totalCost / totalDistance : null,
        costPerMonth: totalCost / ownershipMonths,
      };
    } catch (error) {
      logger.error('Failed to compute vehicle TCO', {
        userId,
        vehicleId,
        year,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute vehicle TCO', error);
    }
  }

  async getVehicleExpenses(
    userId: string,
    vehicleId: string,
    range: DateRange,
    timeZone?: string,
    hideFinancials = false
  ): Promise<VehicleExpensesData> {
    const calendar = zonedCalendar(timeZone);
    try {
      const [allExpenses, vehicleUnitsMap] = await Promise.all([
        this.lookups.allExpenses(userId, range, [vehicleId], hideFinancials),
        this.lookups.allVehicleUnits(userId),
      ]);
      const fuelRows = allExpenses.filter((e) => e.category === 'fuel');
      const scale = canonicalScale(vehicleUnitsFor(vehicleUnitsMap, vehicleId));
      return {
        maintenanceCosts: buildVehicleMaintenanceCosts(allExpenses, calendar),
        fuelEfficiencyAndCost: buildFuelEfficiencyAndCost(fuelRows, scale, calendar),
        expenseBreakdown: buildVehicleExpenseBreakdown(allExpenses),
      };
    } catch (error) {
      logger.error('Failed to compute vehicle expenses', {
        userId,
        vehicleId,
        range,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute vehicle expenses', error);
    }
  }
}
