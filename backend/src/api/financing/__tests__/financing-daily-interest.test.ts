import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { amortizedBalance, amortizedSchedule, type DatedPayment } from '../repository';

const DAILY_LOAN = {
  originalAmount: 2_000_000,
  apr: 7.3,
  startDate: new Date('2024-03-04T12:00:00Z'),
  financingType: 'loan',
  interestMethod: 'daily_simple',
};

const paid = (day: string, amount: number): DatedPayment => ({
  date: new Date(`${day}T12:00:00Z`),
  amount,
});

const PAYMENTS = [
  paid('2024-04-01', 40_000),
  paid('2024-05-01', 40_000),
  paid('2024-05-11', 100_000),
  paid('2024-06-01', 40_000),
  paid('2024-07-15', 10_000),
  paid('2024-08-01', 40_000),
];

describe('amortizedSchedule with daily simple interest', () => {
  test('charges APR / 365 per day between the funding date and each payment', () => {
    const schedule = amortizedSchedule(DAILY_LOAN, PAYMENTS, 'UTC');
    expect(
      schedule.map(({ interestAmount, principalAmount, remainingBalance }) => ({
        interestAmount,
        principalAmount,
        remainingBalance,
      }))
    ).toEqual([
      { interestAmount: 11_200, principalAmount: 28_800, remainingBalance: 1_971_200 },
      { interestAmount: 11_827, principalAmount: 28_173, remainingBalance: 1_943_027 },
      { interestAmount: 3_886, principalAmount: 96_114, remainingBalance: 1_846_913 },
      { interestAmount: 7_757, principalAmount: 32_243, remainingBalance: 1_814_670 },
      { interestAmount: 10_000, principalAmount: 0, remainingBalance: 1_820_639 },
      { interestAmount: 12_139, principalAmount: 27_861, remainingBalance: 1_786_809 },
    ]);
    expect(amortizedBalance(DAILY_LOAN, PAYMENTS, 'UTC')).toBe(1_786_809);
  });

  test('a long first period is charged in full, with no one-month cap', () => {
    const late = { ...DAILY_LOAN, startDate: new Date('2024-02-03T12:00:00Z') };
    const [first] = amortizedSchedule(late, [paid('2024-04-01', 40_000)], 'UTC');
    expect(first?.interestAmount).toBe(23_200);
  });

  test('a payment dated before the funding date accrues no interest', () => {
    const [early] = amortizedSchedule(DAILY_LOAN, [paid('2024-03-01', 40_000)], 'UTC');
    expect(early?.interestAmount).toBe(0);
    expect(early?.remainingBalance).toBe(1_960_000);
  });

  test('payments are applied in date order whatever order they arrive in', () => {
    expect(amortizedBalance(DAILY_LOAN, [...PAYMENTS].reverse(), 'UTC')).toBe(1_786_809);
  });

  test('a lease or a zero-APR loan with the daily method has no interest', () => {
    for (const terms of [
      { ...DAILY_LOAN, financingType: 'lease' },
      { ...DAILY_LOAN, apr: 0 },
    ]) {
      expect(amortizedBalance(terms, PAYMENTS.slice(0, 2), 'UTC')).toBe(1_920_000);
    }
  });

  test('the monthly method gives the same result with or without the method set', () => {
    const monthlyLoan = { ...DAILY_LOAN, interestMethod: 'monthly' };
    const { interestMethod: _method, ...unset } = DAILY_LOAN;
    expect(amortizedSchedule(monthlyLoan, PAYMENTS, 'UTC')).toEqual(
      amortizedSchedule(unset, PAYMENTS, 'UTC')
    );
    expect(amortizedBalance(monthlyLoan, PAYMENTS, 'UTC')).not.toBe(1_786_809);
  });
});

describe('daily simple interest loans over HTTP', () => {
  const CAR = 'daily-car';
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
    await seedCar(ctx, CAR);
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  async function seedDailyLoan(): Promise<string> {
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'loan',
      provider: 'Test Credit Union',
      originalAmount: 20000,
      apr: 7.3,
      termMonths: 60,
      startDate: '2024-03-04',
      firstPaymentDate: '2024-04-01',
      interestMethod: 'daily_simple',
      paymentAmount: 400,
      paymentFrequency: 'monthly',
    });
    const body = await json<DataEnvelope<{ id: string }>>(res);
    expect(res.status, JSON.stringify(body)).toBeLessThan(300);
    return body.data.id;
  }

  async function seedPayment(id: string, financingId: string, payment: DatedPayment) {
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id)
       VALUES (?, ?, ?, 'financial', ?, ?, 'financing', ?)`,
      [id, CAR, ctx.user.id, payment.date.getTime() / 1000, payment.amount, financingId]
    );
  }

  test('stores the method and first due date and returns the daily balance', async () => {
    const financingId = await seedDailyLoan();
    for (const [index, payment] of PAYMENTS.slice(0, 4).entries()) {
      await seedPayment(`pay-${index}`, financingId, payment);
    }

    const financing = await json<
      DataEnvelope<{ interestMethod: string; firstPaymentDate: string; computedBalance: number }>
    >(await ctx.authed('GET', `/api/v1/financing/vehicles/${CAR}/financing?timeZone=UTC`));
    expect(financing.data.interestMethod).toBe('daily_simple');
    expect(new Date(financing.data.firstPaymentDate).toISOString().slice(0, 10)).toBe(
      '2024-04-01'
    );
    expect(financing.data.computedBalance).toBe(18146.7);

    const schedule = await json<DataEnvelope<{ interestAmount: number }[]>>(
      await ctx.authed('GET', `/api/v1/financing/${financingId}/payments?timeZone=UTC`)
    );
    expect(schedule.data.map((entry) => entry.interestAmount)).toEqual([
      112, 118.27, 38.86, 77.57,
    ]);

    const vehicles = await json<
      DataEnvelope<{ id: string; financing?: { computedBalance: number } }[]>
    >(await ctx.authed('GET', '/api/v1/vehicles?timeZone=UTC'));
    expect(vehicles.data.find((v) => v.id === CAR)?.financing?.computedBalance).toBe(18146.7);
  });

  test('a loan saved without a method uses monthly interest', async () => {
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'loan',
      provider: 'Test Bank',
      originalAmount: 20000,
      apr: 7.3,
      termMonths: 60,
      startDate: '2024-03-04',
      paymentAmount: 400,
    });
    const body = await json<DataEnvelope<{ interestMethod: string; firstPaymentDate: null }>>(res);
    expect(body.data.interestMethod).toBe('monthly');
    expect(body.data.firstPaymentDate).toBeNull();
  });

  test('rejects an unknown interest method', async () => {
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'loan',
      provider: 'Test Bank',
      originalAmount: 20000,
      apr: 7.3,
      termMonths: 60,
      startDate: '2024-03-04',
      paymentAmount: 400,
      interestMethod: 'compound_daily',
    });
    expect(res.status).toBe(400);
  });
});
