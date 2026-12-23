import { and, asc, eq, inArray } from 'drizzle-orm';
import { insertionOrder } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import {
  expenses,
  type InsurancePolicy,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  users,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { DatabaseError } from '../../errors';
import {
  buildAmortizationSchedule,
  type Calendar,
  shiftedMonthKey,
  zonedCalendar,
} from '../../utils/analytics-charts';
import { effectiveMonthlyPremium, termBillingMonths } from '../../utils/calculations';
import { logger } from '../../utils/logger';
import { storedTimeZone } from '../../utils/time-zone';
import type { ReadableVehicle } from '../../utils/vehicle-access';
import { FinancingRepository } from '../financing/repository';
import { isTermInForce } from '../insurance/in-force';
import { type AnalyticsPreload, monthsBetween, toDate, type VehicleFilter } from './shared';
import { vehicleName } from './vehicle-scope';

export interface FinancingData {
  summary: {
    totalMonthlyPayments: number;
    remainingBalance: number;
    monthlyInterestEstimate: number;
    activeCount: number;
    loanCount: number;
    leaseCount: number;
  };
  vehicleDetails: Array<{
    vehicleId: string;
    vehicleName: string;
    financingType: 'loan' | 'lease' | 'own';
    monthlyPayment: number;
    remainingBalance: number;
    apr: number | null;
    monthlyInterestEstimate: number;
    monthsRemaining: number;
  }>;
  monthlyTimeline: Array<{
    month: string;
    vehicles: Array<{ vehicleId: string; vehicleName: string; amount: number }>;
  }>;
  typeDistribution: Array<{ type: string; value: number; count: number }>;
  loanBreakdown: Array<{ month: string; interest: number; principal: number }>;
}

export interface InsuranceData {
  summary: {
    totalMonthlyPremiums: number;
    totalAnnualPremiums: number;
    activePoliciesCount: number;
  };
  vehicleDetails: Array<{
    vehicleId: string;
    vehicleName: string;
    carrier: string;
    monthlyPremium: number;
    annualPremium: number;
    deductible: number | null;
    coverageType: string | null;
  }>;
  monthlyPremiumTrend: Array<{ month: string; premiums: number }>;
  costByCarrier: Array<{ carrier: string; annualPremium: number; vehicleCount: number }>;
}

interface TermLink {
  termId: string;
  vehicleId: string;
  premiumAmount?: number | null;
}

function termVehicleWeights(junctionRows: readonly TermLink[], termId: string) {
  const links = junctionRows.filter((j) => j.termId === termId);
  const covered = [...new Set(links.map((j) => j.vehicleId))];
  const amounts = new Map<string, number>();
  for (const link of links) {
    if (link.premiumAmount == null) continue;
    amounts.set(link.vehicleId, (amounts.get(link.vehicleId) ?? 0) + link.premiumAmount);
  }
  const sum = [...amounts.values()].reduce((acc, amount) => acc + amount, 0);
  const fromAmounts = amounts.size === covered.length && sum > 0;
  return new Map(
    covered.map((id) => [id, fromAmounts ? (amounts.get(id) ?? 0) / sum : 1 / covered.length])
  );
}

function keptVehicleIds(
  covered: string[],
  selected: ReadonlySet<string> | undefined,
  excluded: ReadonlySet<string> | undefined
): string[] {
  return covered.filter((id) => (!selected || selected.has(id)) && !excluded?.has(id));
}

function selectedShare(
  weights: ReadonlyMap<string, number>,
  selected: ReadonlySet<string> | undefined,
  excluded?: ReadonlySet<string>
): number {
  if (!selected && !excluded?.size) return 1;
  if (weights.size === 0) return selected ? 0 : 1;
  return keptVehicleIds([...weights.keys()], selected, excluded).reduce(
    (sum, id) => sum + (weights.get(id) ?? 0),
    0
  );
}

interface HeldInsurance {
  policyRows: InsurancePolicy[];
  termRows: Array<{
    id: string;
    policyId: string;
    startDate: Date | null;
    endDate: Date | null;
    monthlyCost: number | null;
    totalCost: number | null;
    deductibleAmount: number | null;
    coverageDescription: string | null;
  }>;
  junctionRows: TermLink[];
  archivedVehicleIds: Set<string>;
  billingTimeZone: string | undefined;
}

interface InsuranceZones {
  display: string | undefined;
  billing: string | undefined;
}

function mergeInsurance(parts: InsuranceData[]): InsuranceData {
  const monthly = new Map<string, number>();
  const carriers = new Map<string, { annualPremium: number; vehicleCount: number }>();
  for (const part of parts) {
    for (const m of part.monthlyPremiumTrend) {
      monthly.set(m.month, (monthly.get(m.month) ?? 0) + m.premiums);
    }
    for (const c of part.costByCarrier) {
      const entry = carriers.get(c.carrier) ?? { annualPremium: 0, vehicleCount: 0 };
      entry.annualPremium += c.annualPremium;
      entry.vehicleCount += c.vehicleCount;
      carriers.set(c.carrier, entry);
    }
  }
  const sum = (pick: (d: InsuranceData['summary']) => number) =>
    parts.reduce((total, part) => total + pick(part.summary), 0);
  return {
    summary: {
      totalMonthlyPremiums: sum((d) => d.totalMonthlyPremiums),
      totalAnnualPremiums: sum((d) => d.totalAnnualPremiums),
      activePoliciesCount: sum((d) => d.activePoliciesCount),
    },
    vehicleDetails: parts.flatMap((part) => part.vehicleDetails),
    monthlyPremiumTrend: [...monthly]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, premiums]) => ({ month, premiums })),
    costByCarrier: [...carriers].map(([carrier, data]) => ({ carrier, ...data })),
  };
}

export interface FinancingLookups {
  namesOf(
    userId: string,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[] | undefined,
    preload?: AnalyticsPreload
  ): Promise<Map<string, string>>;
  nameMap(userId: string): Promise<Map<string, string>>;
}

export class FinancingAnalytics {
  constructor(
    private readonly db: AppDb,
    private readonly lookups: FinancingLookups
  ) {}

  private async computeActiveBalances(
    financingRows: Array<{ id: string; isActive: boolean }>,
    timeZone: string | undefined
  ): Promise<Map<string, number>> {
    return new FinancingRepository(this.db).computeBalances(
      financingRows.filter((fin) => fin.isActive).map((fin) => fin.id),
      timeZone
    );
  }

  private buildFinancingVehicleDetails(
    financingRows: Array<{
      id: string;
      vehicleId: string;
      isActive: boolean;
      financingType: string;
      paymentAmount: number;
      originalAmount: number;
      apr: number | null;
      termMonths: number;
      startDate: Date | null;
    }>,
    vehicleNameMap: Map<string, string>,
    balances: Map<string, number>,
    calendar: Calendar
  ): {
    vehicleDetails: FinancingData['vehicleDetails'];
    totalMonthlyPayments: number;
    remainingBalance: number;
    loanCount: number;
    leaseCount: number;
    activeIds: Set<string>;
  } {
    const vehicleDetails: FinancingData['vehicleDetails'] = [];
    let totalMonthlyPayments = 0;
    let remainingBalance = 0;
    let loanCount = 0;
    let leaseCount = 0;
    const activeIds = new Set<string>();

    for (const fin of financingRows) {
      if (!fin.isActive) continue;
      activeIds.add(fin.id);
      totalMonthlyPayments += fin.paymentAmount;
      const computedBalance = balances.get(fin.id) ?? 0;
      remainingBalance += computedBalance;
      if (fin.financingType === 'loan') loanCount++;
      if (fin.financingType === 'lease') leaseCount++;
      vehicleDetails.push(
        this.buildSingleFinancingDetail(fin, vehicleNameMap, computedBalance, calendar)
      );
    }

    for (const [vId, vName] of vehicleNameMap) {
      if (!financingRows.some((f) => f.vehicleId === vId && f.isActive)) {
        vehicleDetails.push({
          vehicleId: vId,
          vehicleName: vName,
          financingType: 'own',
          monthlyPayment: 0,
          remainingBalance: 0,
          apr: null,
          monthlyInterestEstimate: 0,
          monthsRemaining: 0,
        });
      }
    }

    return {
      vehicleDetails,
      totalMonthlyPayments,
      remainingBalance,
      loanCount,
      leaseCount,
      activeIds,
    };
  }

  private buildSingleFinancingDetail(
    fin: {
      vehicleId: string;
      financingType: string;
      paymentAmount: number;
      originalAmount: number;
      apr: number | null;
      termMonths: number;
      startDate: Date | null;
    },
    vehicleNameMap: Map<string, string>,
    computedBalance: number,
    calendar: Calendar
  ): FinancingData['vehicleDetails'][number] {
    const monthlyInterestEstimate =
      fin.financingType === 'loan' && fin.apr ? (computedBalance * (fin.apr / 100)) / 12 : 0;
    const startDate = toDate(fin.startDate ?? 0);
    const now = new Date();
    const monthsElapsed = Math.max(0, monthsBetween(startDate, now, calendar));
    return {
      vehicleId: fin.vehicleId,
      vehicleName: vehicleNameMap.get(fin.vehicleId) ?? 'Unknown',
      financingType: fin.financingType as 'loan' | 'lease' | 'own',
      monthlyPayment: fin.paymentAmount,
      remainingBalance: computedBalance,
      apr: fin.apr,
      monthlyInterestEstimate,
      monthsRemaining: Math.max(0, fin.termMonths - monthsElapsed),
    };
  }

  private buildFinancingTimeline(
    vehicleDetails: FinancingData['vehicleDetails'],
    calendar: Calendar
  ): FinancingData['monthlyTimeline'] {
    const now = new Date();
    const maxMonths = Math.max(
      ...vehicleDetails.map((d) => d.monthsRemaining).filter((m) => m > 0),
      0
    );
    const timeline: FinancingData['monthlyTimeline'] = [];
    for (let m = 0; m < Math.min(maxMonths, 24); m++) {
      const monthKey = shiftedMonthKey(now, m, calendar);
      const monthVehicles = vehicleDetails
        .filter((d) => d.monthsRemaining > m && d.monthlyPayment > 0)
        .map((d) => ({
          vehicleId: d.vehicleId,
          vehicleName: d.vehicleName,
          amount: d.monthlyPayment,
        }));
      if (monthVehicles.length > 0) timeline.push({ month: monthKey, vehicles: monthVehicles });
    }
    return timeline;
  }

  private buildLoanBreakdown(
    financingRows: Array<{
      id: string;
      isActive: boolean;
      financingType: string;
      apr: number | null;
      originalAmount: number;
      paymentAmount: number;
    }>,
    balances: Map<string, number>,
    calendar: Calendar
  ): FinancingData['loanBreakdown'] {
    const activeLoans = financingRows.filter((f) => f.isActive && f.financingType === 'loan');
    if (activeLoans.length === 0) return [];

    const now = new Date();

    const loans = activeLoans.map((loan) => ({
      balance: balances.get(loan.id) ?? 0,
      apr: loan.apr ?? 0,
      paymentAmount: loan.paymentAmount,
    }));
    const monthKeys = Array.from({ length: 12 }, (_, m) => shiftedMonthKey(now, m, calendar));

    return buildAmortizationSchedule(loans, monthKeys);
  }

  private buildInsuranceDetails(
    activePolicies: Array<{ id: string; company: string }>,
    termRows: Array<{
      id: string;
      policyId: string;
      startDate: Date | null;
      endDate: Date | null;
      monthlyCost: number | null;
      totalCost: number | null;
      deductibleAmount: number | null;
      coverageDescription: string | null;
    }>,
    junctionRows: readonly TermLink[],
    vehicleNameMap: Map<string, string>,
    calendar: Calendar,
    zones: InsuranceZones,
    selected?: ReadonlySet<string>,
    excluded?: ReadonlySet<string>
  ): {
    vehicleDetails: InsuranceData['vehicleDetails'];
    totalMonthlyPremiums: number;
    totalAnnualPremiums: number;
    carrierMap: Map<string, { annualPremium: number; vehicleIds: Set<string> }>;
    monthlyMap: Map<string, number>;
    currentPolicyIds: Set<string>;
  } {
    let totalMonthlyPremiums = 0;
    let totalAnnualPremiums = 0;
    const vehicleDetails: InsuranceData['vehicleDetails'] = [];
    const carrierMap = new Map<string, { annualPremium: number; vehicleIds: Set<string> }>();
    const monthlyMap = new Map<string, number>();
    const currentPolicyIds = new Set<string>();

    const now = new Date();
    for (const policy of activePolicies) {
      const policyTerms = termRows
        .filter((t) => t.policyId === policy.id)
        .sort((a, b) => {
          const aEnd = a.endDate instanceof Date ? a.endDate.getTime() : 0;
          const bEnd = b.endDate instanceof Date ? b.endDate.getTime() : 0;
          if (bEnd !== aEnd) return bEnd - aEnd;
          const aStart = a.startDate instanceof Date ? a.startDate.getTime() : 0;
          const bStart = b.startDate instanceof Date ? b.startDate.getTime() : 0;
          return bStart - aStart;
        });
      const latestTerm = policyTerms[0];
      if (!latestTerm) continue;
      const latestShare = selectedShare(
        termVehicleWeights(junctionRows, latestTerm.id),
        selected,
        excluded
      );
      if (latestShare > 0) {
        this.accumulateMonthlyPremiums(
          monthlyMap,
          latestTerm,
          effectiveMonthlyPremium(latestTerm, zones.billing) * latestShare,
          calendar,
          zones.billing
        );
      }

      const currentTerm = policyTerms.find((t) => isTermInForce(t, now, zones.display));
      if (!currentTerm) continue;
      const weights = termVehicleWeights(junctionRows, currentTerm.id);
      const share = selectedShare(weights, selected, excluded);
      if (share === 0) continue;
      currentPolicyIds.add(policy.id);

      const termMonthly = effectiveMonthlyPremium(currentTerm, zones.billing);
      const monthlyPremium = termMonthly * share;
      const annualPremium = monthlyPremium * 12;
      const coveredVehicleIds = keptVehicleIds([...weights.keys()], selected, excluded);

      totalMonthlyPremiums += monthlyPremium;
      totalAnnualPremiums += annualPremium;

      this.accumulateCarrierData(carrierMap, policy.company, annualPremium, coveredVehicleIds);
      this.buildInsuranceVehicleEntries(
        vehicleDetails,
        coveredVehicleIds,
        weights,
        vehicleNameMap,
        policy.company,
        termMonthly,
        currentTerm
      );
    }

    return {
      vehicleDetails,
      totalMonthlyPremiums,
      totalAnnualPremiums,
      carrierMap,
      monthlyMap,
      currentPolicyIds,
    };
  }

  private accumulateCarrierData(
    carrierMap: Map<string, { annualPremium: number; vehicleIds: Set<string> }>,
    company: string,
    annualPremium: number,
    coveredVehicleIds: string[]
  ): void {
    const entry = carrierMap.get(company) ?? { annualPremium: 0, vehicleIds: new Set<string>() };
    entry.annualPremium += annualPremium;
    for (const vId of coveredVehicleIds) entry.vehicleIds.add(vId);
    carrierMap.set(company, entry);
  }

  private buildInsuranceVehicleEntries(
    vehicleDetails: InsuranceData['vehicleDetails'],
    coveredVehicleIds: string[],
    weights: ReadonlyMap<string, number>,
    vehicleNameMap: Map<string, string>,
    carrier: string,
    termMonthly: number,
    term: { deductibleAmount: number | null; coverageDescription: string | null }
  ): void {
    for (const vId of coveredVehicleIds) {
      const monthly = termMonthly * (weights.get(vId) ?? 0);
      vehicleDetails.push({
        vehicleId: vId,
        vehicleName: vehicleNameMap.get(vId) ?? 'Unknown',
        carrier,
        monthlyPremium: monthly,
        annualPremium: monthly * 12,
        deductible: term.deductibleAmount ?? null,
        coverageType: term.coverageDescription ?? null,
      });
    }
  }

  private accumulateMonthlyPremiums(
    monthlyMap: Map<string, number>,
    term: { startDate: Date | null; endDate: Date | null },
    monthlyPremium: number,
    calendar: Calendar,
    billingTimeZone: string | undefined
  ): void {
    if (!term.startDate || !term.endDate) return;
    const start = toDate(term.startDate);
    const months = termBillingMonths(start, toDate(term.endDate), billingTimeZone);
    for (let i = 0; i < months; i++) {
      const key = shiftedMonthKey(start, i, calendar);
      monthlyMap.set(key, (monthlyMap.get(key) ?? 0) + monthlyPremium);
    }
  }

  async getFinancing(
    userId: string,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<FinancingData> {
    const calendar = zonedCalendar(timeZone);
    try {
      const vehicleNameMap = await this.lookups.namesOf(
        userId,
        filter,
        readable?.filter((v) => !v.hideFinancials),
        preload
      );
      const userVehicleIds = [...vehicleNameMap.keys()];
      if (userVehicleIds.length === 0) {
        return {
          summary: {
            totalMonthlyPayments: 0,
            remainingBalance: 0,
            monthlyInterestEstimate: 0,
            activeCount: 0,
            loanCount: 0,
            leaseCount: 0,
          },
          vehicleDetails: [],
          monthlyTimeline: [],
          typeDistribution: [],
          loanBreakdown: [],
        };
      }

      const financingRows = await this.db
        .select()
        .from(vehicleFinancing)
        .where(inArray(vehicleFinancing.vehicleId, userVehicleIds));
      const balances = await this.computeActiveBalances(financingRows, timeZone);
      const {
        vehicleDetails,
        totalMonthlyPayments,
        remainingBalance,
        loanCount,
        leaseCount,
        activeIds,
      } = this.buildFinancingVehicleDetails(financingRows, vehicleNameMap, balances, calendar);

      const monthlyTimeline = this.buildFinancingTimeline(vehicleDetails, calendar);

      const typeMap = new Map<string, { value: number; count: number }>();
      for (const d of vehicleDetails) {
        const entry = typeMap.get(d.financingType) ?? { value: 0, count: 0 };
        entry.value += d.monthlyPayment;
        entry.count++;
        typeMap.set(d.financingType, entry);
      }
      const typeDistribution = Array.from(typeMap.entries()).map(([type, data]) => ({
        type,
        value: data.value,
        count: data.count,
      }));

      return {
        summary: {
          totalMonthlyPayments,
          remainingBalance,
          monthlyInterestEstimate: vehicleDetails.reduce(
            (s, d) => s + d.monthlyInterestEstimate,
            0
          ),
          activeCount: activeIds.size,
          loanCount,
          leaseCount,
        },
        vehicleDetails,
        monthlyTimeline,
        typeDistribution,
        loanBreakdown: this.buildLoanBreakdown(financingRows, balances, calendar),
      };
    } catch (error) {
      logger.error('Failed to compute financing analytics', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute financing analytics', error);
    }
  }

  private async insuranceAcrossOwners(
    userId: string,
    timeZone: string | undefined,
    filter: VehicleFilter,
    readable: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<InsuranceData> {
    const shared = new Map<string, string[]>();
    for (const v of readable) {
      if (v.ownerId === userId || v.hideFinancials) continue;
      shared.set(v.ownerId, [...(shared.get(v.ownerId) ?? []), v.vehicleId]);
    }
    const owners: [string, VehicleFilter][] = [[userId, filter], ...shared];
    try {
      const [held, ...names] = await Promise.all([
        this.queryInsuranceRows(owners.map(([ownerId]) => ownerId)),
        ...owners.map(([ownerId]) => this.ownerVehicleNames(ownerId, preload)),
      ]);
      const own = new Set(readable.filter((v) => v.ownerId === userId).map((v) => v.vehicleId));
      const archived = [...(held.get(userId)?.archivedVehicleIds ?? [])];
      const outOfScope = filter ? undefined : new Set(archived.filter((id) => !own.has(id)));
      const parts = owners.map(([ownerId, ownerFilter], i) =>
        this.insuranceFrom(
          ownerId,
          timeZone,
          ownerFilter,
          held.get(ownerId),
          names[i] ?? new Map(),
          ownerId === userId ? outOfScope : undefined
        )
      );
      return mergeInsurance(parts);
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      logger.error('Failed to compute insurance analytics', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute insurance analytics', error);
    }
  }

  private ownerVehicleNames(
    ownerId: string,
    preload?: AnalyticsPreload
  ): Promise<Map<string, string>> {
    if (!preload?.vehicles) return this.lookups.nameMap(ownerId);
    const names = new Map<string, string>();
    for (const vehicle of preload.vehicles.values()) {
      if (vehicle.userId === ownerId) names.set(vehicle.id, vehicleName(vehicle));
    }
    return Promise.resolve(names);
  }

  private async queryInsuranceRows(
    ownerIds: readonly string[]
  ): Promise<Map<string, HeldInsurance>> {
    const rows = await this.db
      .select({
        policy: insurancePolicies,
        term: {
          id: insuranceTerms.id,
          policyId: insuranceTerms.policyId,
          startDate: insuranceTerms.startDate,
          endDate: insuranceTerms.endDate,
          monthlyCost: insuranceTerms.monthlyCost,
          totalCost: insuranceTerms.totalCost,
          deductibleAmount: insuranceTerms.deductibleAmount,
          coverageDescription: insuranceTerms.coverageDescription,
        },
        link: { termId: insuranceTermVehicles.termId, vehicleId: insuranceTermVehicles.vehicleId },
        premiumAmount: expenses.expenseAmount,
        linkArchivedAt: vehicles.archivedAt,
        ownerTimeZone: users.timeZone,
      })
      .from(insurancePolicies)
      .innerJoin(users, eq(users.id, insurancePolicies.userId))
      .leftJoin(insuranceTerms, eq(insuranceTerms.policyId, insurancePolicies.id))
      .leftJoin(insuranceTermVehicles, eq(insuranceTermVehicles.termId, insuranceTerms.id))
      .leftJoin(vehicles, eq(vehicles.id, insuranceTermVehicles.vehicleId))
      .leftJoin(
        expenses,
        and(
          eq(expenses.sourceType, 'insurance_term'),
          eq(expenses.sourceId, insuranceTermVehicles.termId),
          eq(expenses.vehicleId, insuranceTermVehicles.vehicleId),
          eq(expenses.userId, insurancePolicies.userId)
        )
      )
      .where(inArray(insurancePolicies.userId, [...new Set(ownerIds)]))
      .orderBy(
        insertionOrder(insurancePolicies, insurancePolicies.id),
        insertionOrder(insuranceTerms, insuranceTerms.id),
        asc(insuranceTermVehicles.vehicleId)
      );
    const held = new Map<string, HeldInsurance>();
    const seenPolicies = new Set<string>();
    const seenTerms = new Set<string>();
    for (const { policy, term, link, premiumAmount, linkArchivedAt, ownerTimeZone } of rows) {
      const entry = held.get(policy.userId) ?? {
        policyRows: [],
        termRows: [],
        junctionRows: [],
        archivedVehicleIds: new Set<string>(),
        billingTimeZone: storedTimeZone(ownerTimeZone),
      };
      held.set(policy.userId, entry);
      if (!seenPolicies.has(policy.id)) {
        seenPolicies.add(policy.id);
        entry.policyRows.push(policy);
      }
      if (term && !seenTerms.has(term.id)) {
        seenTerms.add(term.id);
        entry.termRows.push(term);
      }
      if (link) entry.junctionRows.push({ ...link, premiumAmount });
      if (link && linkArchivedAt != null) entry.archivedVehicleIds.add(link.vehicleId);
    }
    return held;
  }

  async getInsurance(
    userId: string,
    timeZone?: string,
    filter?: VehicleFilter,
    readable?: readonly ReadableVehicle[],
    preload?: AnalyticsPreload
  ): Promise<InsuranceData> {
    if (readable) return this.insuranceAcrossOwners(userId, timeZone, filter, readable, preload);
    try {
      const [vehicleNameMap, held] = await Promise.all([
        this.lookups.nameMap(userId),
        this.queryInsuranceRows([userId]),
      ]);
      return this.insuranceFrom(userId, timeZone, filter, held.get(userId), vehicleNameMap);
    } catch (error) {
      logger.error('Failed to compute insurance analytics', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute insurance analytics', error);
    }
  }

  private insuranceFrom(
    userId: string,
    timeZone: string | undefined,
    filter: VehicleFilter,
    held: HeldInsurance | undefined,
    vehicleNameMap: Map<string, string>,
    excluded?: ReadonlySet<string>
  ): InsuranceData {
    const calendar = zonedCalendar(timeZone);
    try {
      const emptyResult: InsuranceData = {
        summary: { totalMonthlyPremiums: 0, totalAnnualPremiums: 0, activePoliciesCount: 0 },
        vehicleDetails: [],
        monthlyPremiumTrend: [],
        costByCarrier: [],
      };
      if (!held || held.policyRows.length === 0) return emptyResult;
      const { policyRows, termRows, junctionRows } = held;

      const activePolicies = policyRows.filter((p) => p.isActive);

      const {
        vehicleDetails,
        totalMonthlyPremiums,
        totalAnnualPremiums,
        carrierMap,
        monthlyMap,
        currentPolicyIds,
      } = this.buildInsuranceDetails(
        activePolicies,
        termRows,
        junctionRows,
        vehicleNameMap,
        calendar,
        { display: timeZone, billing: held.billingTimeZone },
        filter ? new Set(filter) : undefined,
        excluded
      );

      return {
        summary: {
          totalMonthlyPremiums,
          totalAnnualPremiums,
          activePoliciesCount: currentPolicyIds.size,
        },
        vehicleDetails,
        monthlyPremiumTrend: Array.from(monthlyMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([month, premiums]) => ({ month, premiums })),
        costByCarrier: Array.from(carrierMap.entries()).map(([carrier, data]) => ({
          carrier,
          annualPremium: data.annualPremium,
          vehicleCount: data.vehicleIds.size,
        })),
      };
    } catch (error) {
      logger.error('Failed to compute insurance analytics', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to compute insurance analytics', error);
    }
  }
}
