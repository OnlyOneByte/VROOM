import { and, asc, eq, exists, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { insertionOrder } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import {
  expenses,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
  type Vehicle,
  vehicles,
} from '../../db/schema';
import type { ExpenseCategory } from '../../db/types';
import { DatabaseError, ValidationError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES, parseUnitPreferences, type UnitPreferences } from '../../types';
import type {
  FuelEfficiencyPoint,
  FuelExpenseRow,
  GeneralExpenseRow,
} from '../../utils/analytics-charts';
import {
  hiddenFinancialsScope,
  ownedVehiclesScope,
  type ReadableVehicle,
  readableVehiclesScope,
} from '../../utils/vehicle-access';
import { termInForceAt } from '../insurance/in-force';
import { FinancingAnalytics, type FinancingData, type InsuranceData } from './financing';
import { type FuelAdvancedData, FuelAnalytics, type FuelStatsData } from './fuel';
import type { AnalyticsPreload, DateRange, VehicleFilter } from './shared';
import {
  type AnalyticsSummaryData,
  type CrossVehicleData,
  type QuickStatsData,
  SummaryAnalytics,
} from './summary';
import {
  VehicleAnalytics,
  type VehicleExpensesData,
  type VehicleHealthData,
  type VehicleHealthInputs,
  type VehicleTCOData,
} from './vehicle';
import { ownerScope, vehicleName } from './vehicle-scope';

export type { FuelEfficiencyPoint } from '../../utils/analytics-charts';
export type { FinancingData, InsuranceData } from './financing';
export type { FuelAdvancedData, FuelStatsData } from './fuel';
export type { AnalyticsPreload, DateRange, VehicleFilter } from './shared';
export { monthsBetween, toDate } from './shared';
export type { AnalyticsSummaryData, CrossVehicleData, QuickStatsData } from './summary';
export type { TcoBucket, VehicleExpensesData, VehicleTCOData } from './vehicle';
export { calendarYearRange, monthsOwnedInYear, tcoBucket } from './vehicle';

export class AnalyticsRepository {
  private vehicleNameCache = new Map<string, { data: Map<string, string>; timestamp: number }>();
  private static readonly VEHICLE_NAME_CACHE_TTL = 5_000;
  private static readonly VEHICLE_NAME_CACHE_MAX_SIZE = 100;

  private db: AppDb;

  private financing: FinancingAnalytics;

  private fuel: FuelAnalytics;

  private summary: SummaryAnalytics;

  private vehicle: VehicleAnalytics;

  constructor(db: AppDb) {
    this.db = db;
    const namesOf = (
      userId: string,
      filter: VehicleFilter,
      readable: readonly ReadableVehicle[] | undefined,
      preload?: AnalyticsPreload
    ) => this.vehicleNamesOf(userId, filter, readable, preload);
    const units = {
      userUnitsOf: (userId: string, preload?: AnalyticsPreload) =>
        this.userUnitsOf(userId, preload),
      allVehicleUnits: (userId: string) => this.getAllVehicleUnits(userId),
      vehicleUnitsOf: (
        userId: string,
        readable: readonly ReadableVehicle[] | undefined,
        preload?: AnalyticsPreload
      ) => this.vehicleUnitsOf(userId, readable, preload),
    };
    this.financing = new FinancingAnalytics(db, {
      namesOf,
      nameMap: (userId) => this.queryVehicleNameMap(userId),
    });
    this.fuel = new FuelAnalytics(db, {
      ...units,
      namesOf,
      fuelExpenses: (userId, range, filter) => this.queryFuelExpenses(userId, range, filter),
      maintenanceExpenses: (userId, range, filter, hideFinancials) =>
        this.queryAllExpenses(userId, range, filter, hideFinancials, 'maintenance'),
    });
    this.summary = new SummaryAnalytics(db, {
      ...units,
      namesOf,
      coveredVehicleIdsOf: (owners, timeZone) => this.queryCoveredVehicleIdsOf(owners, timeZone),
    });
    this.vehicle = new VehicleAnalytics(db, {
      nameMap: (userId, filter) => this.queryVehicleNameMap(userId, filter),
      healthInputs: (vehicleId, ownerId, timeZone) =>
        this.queryHealthInputs(vehicleId, ownerId, timeZone),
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
      .where(ownedVehiclesScope(userId))
      .orderBy(insertionOrder(vehicles, vehicles.id));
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
    category?: ExpenseCategory,
    readable?: readonly ReadableVehicle[]
  ): Promise<GeneralExpenseRow[]> {
    const conditions = ownerScope(userId, filter, readable);
    if (hideFinancials) conditions.push(hiddenFinancialsScope());
    if (category) conditions.push(eq(expenses.category, category));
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

  private async queryHealthInputs(
    vehicleId: string,
    ownerId: string,
    timeZone: string | undefined
  ): Promise<VehicleHealthInputs> {
    const covered = this.coveredVehiclesQuery([[ownerId, [vehicleId]]], timeZone);
    const rows = await this.db
      .select({
        covered: sql<boolean>`${exists(covered)}`.mapWith(Boolean),
        id: expenses.id,
        date: expenses.date,
        mileage: expenses.mileage,
      })
      .from(vehicles)
      .leftJoin(
        expenses,
        and(eq(expenses.vehicleId, vehicles.id), eq(expenses.category, 'maintenance'))
      )
      .where(eq(vehicles.id, vehicleId))
      .orderBy(asc(expenses.date), asc(expenses.mileage), asc(expenses.id));
    return {
      covered: rows[0]?.covered === true,
      maintenance: rows.flatMap(({ id, date, mileage }) =>
        id === null || date === null ? [] : [{ date, mileage }]
      ),
    };
  }

  private coveredVehiclesQuery(
    pairs: readonly (readonly [string, readonly string[]])[],
    timeZone: string | undefined
  ) {
    return this.db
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
          termInForceAt(new Date(), timeZone)
        )
      );
  }

  private async queryCoveredVehicleIdsOf(
    owners: ReadonlyMap<string, readonly string[]>,
    timeZone: string | undefined
  ): Promise<Set<string>> {
    const pairs = [...owners].filter(([, ids]) => ids.length > 0);
    if (pairs.length === 0) return new Set();
    const rows = await this.coveredVehiclesQuery(pairs, timeZone);
    return new Set(rows.map((r) => r.vehicleId));
  }

  async getFuelEfficiencyTrend(
    userId: string,
    vehicleId?: string,
    since?: number
  ): Promise<FuelEfficiencyPoint[]> {
    return this.fuel.getFuelEfficiencyTrend(userId, vehicleId, since);
  }

  async getQuickStats(
    userId: string,
    range: DateRange,
    ytdStart?: number,
    timeZone?: string,
    preload?: AnalyticsPreload
  ): Promise<QuickStatsData> {
    return this.summary.getQuickStats(userId, range, ytdStart, timeZone, preload);
  }

  async getFuelStats(
    userId: string,
    range: DateRange,
    vehicles?: string | VehicleFilter,
    timeZone?: string,
    preload?: AnalyticsPreload
  ): Promise<FuelStatsData> {
    return this.fuel.getFuelStats(userId, range, vehicles, timeZone, preload);
  }

  async getFuelAdvanced(
    userId: string,
    range: DateRange,
    vehicles?: string | VehicleFilter,
    timeZone?: string,
    hideFinancials = false,
    preload?: AnalyticsPreload
  ): Promise<FuelAdvancedData> {
    return this.fuel.getFuelAdvanced(userId, range, vehicles, timeZone, hideFinancials, preload);
  }

  async getCrossVehicle(
    userId: string,
    range: DateRange,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<CrossVehicleData> {
    return this.summary.getCrossVehicle(userId, range, timeZone, filter, readable, preload);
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
    hideFinancials = false,
    known?: Vehicle
  ): Promise<VehicleTCOData> {
    return this.vehicle.getVehicleTCO(userId, vehicleId, year, timeZone, hideFinancials, known);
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

  async getSummary(
    userId: string,
    range: DateRange,
    ytdStart?: number,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<AnalyticsSummaryData> {
    return this.summary.getSummary(userId, range, ytdStart, timeZone, filter, readable, preload);
  }
}
