import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import type { AppDb } from '../../db/handle';
import type { NewVehicleFinancing, VehicleFinancing } from '../../db/schema';
import { expenses, userPreferences, vehicleFinancing, vehicles } from '../../db/schema';
import { DatabaseError } from '../../errors';
import { logger } from '../../utils/logger';
import { BaseRepository } from '../../utils/repository';
import { calendarDayIn } from '../../utils/time-zone';
import { DEFAULT_CURRENCY, insertIfCurrency, ownerCurrencyIs } from '../settings/repository';

export const PAYOFF_BALANCE_THRESHOLD = 100;

export function isEligibleForPayoff(computedBalance: number): boolean {
  return computedBalance <= PAYOFF_BALANCE_THRESHOLD;
}

export function withComputedBalance<T>(
  financing: T,
  computedBalance: number
): T & { computedBalance: number; eligibleForPayoff: boolean } {
  return { ...financing, computedBalance, eligibleForPayoff: isEligibleForPayoff(computedBalance) };
}

const MS_PER_DAY = 86_400_000;

function dayStart(date: Date, timeZone: string | undefined): number {
  if (!timeZone) return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const [year, month, day] = calendarDayIn(date, timeZone).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function addUtcMonthsClamped(dayStart: number, months: number): number {
  const start = new Date(dayStart);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(start.getUTCDate(), lastDay));
}

export function elapsedMonths(startDate: Date, date: Date, timeZone?: string): number {
  const start = dayStart(startDate, timeZone);
  const end = dayStart(date, timeZone);
  if (end <= start) return 0;
  const from = new Date(start);
  const to = new Date(end);
  let whole =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth();
  let anchor = addUtcMonthsClamped(start, whole);
  if (anchor > end) {
    whole--;
    anchor = addUtcMonthsClamped(start, whole);
  }
  const next = addUtcMonthsClamped(start, whole + 1);
  return whole + Math.round((end - anchor) / MS_PER_DAY) / Math.round((next - anchor) / MS_PER_DAY);
}

export const INTEREST_METHODS = ['monthly', 'daily_simple'] as const;

interface AmortizationTerms {
  originalAmount: number;
  apr: number | null;
  startDate: Date;
  financingType: string;
  interestMethod?: string;
}

export interface DatedPayment {
  date: Date;
  amount: number;
}

export interface ScheduledPayment<P extends DatedPayment = DatedPayment> {
  payment: P;
  paymentNumber: number;
  principalAmount: number;
  interestAmount: number;
  remainingBalance: number;
}

export interface FinancingWithPayments {
  financing: VehicleFinancing;
  payments: (DatedPayment & { id: string })[];
  ownerCurrency: string;
}

export interface FinancingOwnerAccount {
  ownerId: string;
  currency: string | null;
}

export interface FinancingWithBalance {
  financing: VehicleFinancing;
  balance: number;
  ownerCurrency: string;
}

export function amortizedSchedule<P extends DatedPayment>(
  terms: AmortizationTerms,
  payments: P[],
  timeZone?: string
): ScheduledPayment<P>[] {
  if (usesDailySimpleInterest(terms)) return dailySimpleSchedule(terms, payments, timeZone);
  const monthlyRate =
    terms.financingType === 'loan' && terms.apr && terms.apr > 0 ? terms.apr / 100 / 12 : 0;
  const ordered = [...payments].sort((a, b) => a.date.getTime() - b.date.getTime());
  let balance = terms.originalAmount;
  const first = ordered[0];
  let accruedMonths = first
    ? Math.max(0, elapsedMonths(terms.startDate, first.date, timeZone) - 1)
    : 0;
  return ordered.map((payment, index) => {
    const months = Math.max(accruedMonths, elapsedMonths(terms.startDate, payment.date, timeZone));
    const interest = Math.round(balance * monthlyRate * (months - accruedMonths));
    accruedMonths = months;
    const interestPaid = Math.min(payment.amount, interest);
    balance = Math.max(0, balance + interest - payment.amount);
    return {
      payment,
      paymentNumber: index + 1,
      principalAmount: payment.amount - interestPaid,
      interestAmount: interestPaid,
      remainingBalance: balance,
    };
  });
}

const DAYS_PER_YEAR = 365;

function usesDailySimpleInterest(terms: AmortizationTerms): boolean {
  return terms.interestMethod === 'daily_simple' && terms.financingType === 'loan';
}

function dailySimpleSchedule<P extends DatedPayment>(
  terms: AmortizationTerms,
  payments: P[],
  timeZone?: string
): ScheduledPayment<P>[] {
  const dailyRate = terms.apr && terms.apr > 0 ? terms.apr / 100 / DAYS_PER_YEAR : 0;
  const ordered = [...payments].sort((a, b) => a.date.getTime() - b.date.getTime());
  let principal = terms.originalAmount;
  let unpaidInterest = 0;
  let lastDay = dayStart(terms.startDate, timeZone);
  return ordered.map((payment, index) => {
    const day = Math.max(lastDay, dayStart(payment.date, timeZone));
    const days = Math.round((day - lastDay) / MS_PER_DAY);
    lastDay = day;
    const interestDue = unpaidInterest + Math.round(principal * dailyRate * days);
    const interestPaid = Math.min(payment.amount, interestDue);
    unpaidInterest = interestDue - interestPaid;
    principal = Math.max(0, principal - (payment.amount - interestPaid));
    return {
      payment,
      paymentNumber: index + 1,
      principalAmount: payment.amount - interestPaid,
      interestAmount: interestPaid,
      remainingBalance: principal + unpaidInterest,
    };
  });
}

export function amortizedBalance(
  terms: AmortizationTerms,
  payments: DatedPayment[],
  timeZone?: string
): number {
  return (
    amortizedSchedule(terms, payments, timeZone).at(-1)?.remainingBalance ?? terms.originalAmount
  );
}

export class FinancingRepository extends BaseRepository<VehicleFinancing, NewVehicleFinancing> {
  constructor(db: AppDb) {
    super(db, vehicleFinancing);
  }

  createIfCurrency(
    data: NewVehicleFinancing,
    ownerId: string,
    currency: string
  ): Promise<VehicleFinancing | null> {
    return insertIfCurrency<VehicleFinancing>(this.db, vehicleFinancing, data, ownerId, currency);
  }

  async findOwnerAccount(id: string): Promise<FinancingOwnerAccount | null> {
    const [row] = await this.db
      .select({ ownerId: vehicles.userId, currency: userPreferences.currencyUnit })
      .from(vehicleFinancing)
      .innerJoin(vehicles, eq(vehicles.id, vehicleFinancing.vehicleId))
      .leftJoin(userPreferences, eq(userPreferences.userId, vehicles.userId))
      .where(eq(vehicleFinancing.id, id))
      .limit(1);
    return row ?? null;
  }

  async findVehicleOwnerCurrency(vehicleId: string): Promise<string | null | undefined> {
    const [row] = await this.db
      .select({ currency: userPreferences.currencyUnit })
      .from(vehicles)
      .leftJoin(userPreferences, eq(userPreferences.userId, vehicles.userId))
      .where(eq(vehicles.id, vehicleId))
      .limit(1);
    return row ? row.currency : undefined;
  }

  async updateIfCurrency(
    id: string,
    data: Partial<NewVehicleFinancing>,
    ownerId: string,
    currency: string
  ): Promise<VehicleFinancing | null> {
    const [row] = await this.db
      .update(vehicleFinancing)
      .set({ ...data, updatedAt: new Date() })
      .where(and(eq(vehicleFinancing.id, id), ownerCurrencyIs(ownerId, currency)))
      .returning();
    return row ?? null;
  }

  async findByVehicleId(vehicleId: string): Promise<VehicleFinancing | null> {
    const result = await this.db
      .select()
      .from(vehicleFinancing)
      .where(eq(vehicleFinancing.vehicleId, vehicleId))
      .limit(1);
    return result[0] || null;
  }

  async findByVehicleIdWithBalance(
    vehicleId: string,
    timeZone?: string
  ): Promise<FinancingWithBalance | null> {
    const sameRowAsFindByVehicleId = this.db
      .select({ id: vehicleFinancing.id })
      .from(vehicleFinancing)
      .where(eq(vehicleFinancing.vehicleId, vehicleId))
      .limit(1);
    const { records, paymentsByFinancing, currencyOf } = await this.loadAmortization(
      eq(vehicleFinancing.id, sameRowAsFindByVehicleId)
    );
    const financing = records[0];
    if (!financing) return null;
    return {
      financing,
      balance: amortizedBalance(financing, paymentsByFinancing.get(financing.id) ?? [], timeZone),
      ownerCurrency: currencyOf(financing.id),
    };
  }

  async computeBalance(financingId: string, timeZone?: string): Promise<number> {
    const balances = await this.computeBalances([financingId], timeZone);
    return balances.get(financingId) ?? 0;
  }

  async findWithPayments(financingId: string): Promise<FinancingWithPayments | null> {
    const { records, paymentsByFinancing, currencyOf } = await this.loadAmortization(
      eq(vehicleFinancing.id, financingId)
    );
    const financing = records[0];
    if (!financing) return null;
    return {
      financing,
      payments: paymentsByFinancing.get(financing.id) ?? [],
      ownerCurrency: currencyOf(financing.id),
    };
  }

  async computeBalances(financingIds: string[], timeZone?: string): Promise<Map<string, number>> {
    const balances = new Map<string, number>();
    if (financingIds.length === 0) {
      return balances;
    }
    try {
      const { records, paymentsByFinancing } = await this.loadAmortization(
        inArray(vehicleFinancing.id, financingIds)
      );
      for (const record of records) {
        balances.set(
          record.id,
          amortizedBalance(record, paymentsByFinancing.get(record.id) ?? [], timeZone)
        );
      }
      return balances;
    } catch (error) {
      logger.error('Error batch-computing financing balances', {
        count: financingIds.length,
        error,
      });
      throw new DatabaseError('Failed to compute financing balances', error);
    }
  }

  async findForVehicleWithBalance(
    vehicleId: string,
    timeZone?: string
  ): Promise<FinancingWithBalance | null> {
    const found = await this.findForVehiclesWithBalance([vehicleId], timeZone);
    return found.get(vehicleId) ?? null;
  }

  async findForVehiclesWithBalance(
    vehicleIds: string[],
    timeZone?: string
  ): Promise<Map<string, FinancingWithBalance>> {
    const found = new Map<string, FinancingWithBalance>();
    if (vehicleIds.length === 0) return found;
    const { records, paymentsByFinancing, currencyOf } = await this.loadAmortization(
      inArray(vehicleFinancing.vehicleId, vehicleIds)
    );
    for (const financing of records) {
      if (found.has(financing.vehicleId)) continue;
      const payments = paymentsByFinancing.get(financing.id) ?? [];
      found.set(financing.vehicleId, {
        financing,
        balance: amortizedBalance(financing, payments, timeZone),
        ownerCurrency: currencyOf(financing.id),
      });
    }
    return found;
  }

  private async loadAmortization(where: SQL | undefined) {
    const rows = await this.db
      .select({
        financing: vehicleFinancing,
        currency: userPreferences.currencyUnit,
        payment: { id: expenses.id, date: expenses.date, amount: expenses.expenseAmount },
      })
      .from(vehicleFinancing)
      .innerJoin(vehicles, eq(vehicles.id, vehicleFinancing.vehicleId))
      .leftJoin(userPreferences, eq(userPreferences.userId, vehicles.userId))
      .leftJoin(
        expenses,
        and(eq(expenses.sourceType, 'financing'), eq(expenses.sourceId, vehicleFinancing.id))
      )
      .where(where)
      .orderBy(asc(vehicleFinancing.id), asc(expenses.date), asc(expenses.id));

    const records: VehicleFinancing[] = [];
    const paymentsByFinancing = new Map<string, (DatedPayment & { id: string })[]>();
    const currencies = new Map<string, string>();
    for (const { financing, currency, payment } of rows) {
      if (!paymentsByFinancing.has(financing.id)) {
        records.push(financing);
        paymentsByFinancing.set(financing.id, []);
        currencies.set(financing.id, currency ?? DEFAULT_CURRENCY);
      }
      if (payment) paymentsByFinancing.get(financing.id)?.push(payment);
    }
    const currencyOf = (financingId: string) => currencies.get(financingId) ?? DEFAULT_CURRENCY;
    return { records, paymentsByFinancing, currencyOf };
  }
}
