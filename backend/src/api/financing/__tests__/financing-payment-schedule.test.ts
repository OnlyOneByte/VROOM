import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import type { NewExpense } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, overrideOn, seedCar, seedMembers } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { amortizedBalance, amortizedSchedule, type DatedPayment } from '../repository';

const LOAN = {
  originalAmount: 3_000_000,
  apr: 6,
  startDate: new Date('2024-01-15T12:00:00Z'),
  financingType: 'loan',
};

const monthly = (count: number, amount: number): DatedPayment[] =>
  Array.from({ length: count }, (_, i) => ({
    date: new Date(Date.UTC(2024, 1 + i, 15, 12)),
    amount,
  }));

describe('amortizedSchedule', () => {
  test('numbers payments by date and splits each into principal and interest', () => {
    const payments = monthly(12, 57_998).reverse();
    const schedule = amortizedSchedule(LOAN, payments);

    expect(schedule.map((entry) => entry.paymentNumber)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1)
    );
    const dates = schedule.map((entry) => entry.payment.date.getTime());
    expect(dates).toEqual([...dates].sort((a, b) => a - b));
    for (const entry of schedule) {
      expect(entry.principalAmount + entry.interestAmount).toBe(entry.payment.amount);
      expect(entry.interestAmount).toBeGreaterThan(0);
    }
    expect(schedule[0]?.interestAmount).toBe(15_000);
    expect(schedule.at(-1)?.remainingBalance).toBe(amortizedBalance(LOAN, payments));
  });

  test('a lease or a loan with no APR has no interest', () => {
    for (const terms of [
      { ...LOAN, financingType: 'lease' },
      { ...LOAN, apr: 0 },
      { ...LOAN, apr: null },
    ]) {
      const schedule = amortizedSchedule(terms, monthly(3, 100_000));
      expect(schedule.map((entry) => entry.interestAmount)).toEqual([0, 0, 0]);
      expect(schedule.map((entry) => entry.remainingBalance)).toEqual([
        2_900_000, 2_800_000, 2_700_000,
      ]);
    }
  });

  test('a payment smaller than the interest is all interest and the balance grows', () => {
    const [entry] = amortizedSchedule(LOAN, monthly(1, 10_000));
    expect(entry?.principalAmount).toBe(0);
    expect(entry?.interestAmount).toBe(10_000);
    expect(entry?.remainingBalance).toBe(3_005_000);
  });

  test('no payments means an empty schedule and the original balance', () => {
    expect(amortizedSchedule(LOAN, [])).toEqual([]);
    expect(amortizedBalance(LOAN, [])).toBe(LOAN.originalAmount);
  });
});

describe('GET /api/v1/financing/:financingId/payments', () => {
  const CAR = 'schedule-car';
  let ctx: TestApp;
  let m: Members;

  beforeEach(async () => {
    ctx = await createTestApp();
    await seedCar(ctx, CAR);
    m = await seedMembers(ctx, CAR, 'sched');
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  interface Entry {
    expenseId: string;
    paymentNumber: number;
    principalAmount: number;
    interestAmount: number;
    remainingBalance: number;
  }

  async function seedLoan(): Promise<string> {
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'loan',
      provider: 'Test Credit Union',
      originalAmount: 30000,
      apr: 6,
      termMonths: 60,
      startDate: '2024-01-15',
      paymentAmount: 579.98,
      paymentFrequency: 'monthly',
    });
    const body = await json<DataEnvelope<{ id: string }>>(res);
    expect(res.status, JSON.stringify(body)).toBeLessThan(300);
    return body.data.id;
  }

  async function seedPayment(id: string, financingId: string, month: number, cents: number) {
    await ctx.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id)
       VALUES (?, ?, ?, 'financial', ?, ?, 'financing', ?)`,
      [id, CAR, ctx.user.id, Date.UTC(2024, month, 15, 12) / 1000, cents, financingId]
    );
  }

  const schedulePath = (id: string) => `/api/v1/financing/${id}/payments?timeZone=UTC`;

  test('returns each payment in date order, in currency units, ending at the API balance', async () => {
    const financingId = await seedLoan();
    await seedPayment('pay-b', financingId, 2, 57_998);
    await seedPayment('pay-a', financingId, 1, 57_998);

    const res = await ctx.authed('GET', schedulePath(financingId));
    const body = await json<DataEnvelope<Entry[]>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data).toEqual([
      {
        expenseId: 'pay-a',
        paymentNumber: 1,
        principalAmount: 429.98,
        interestAmount: 150,
        remainingBalance: 29570.02,
      },
      {
        expenseId: 'pay-b',
        paymentNumber: 2,
        principalAmount: 432.13,
        interestAmount: 147.85,
        remainingBalance: 29137.89,
      },
    ]);
    const financing = await json<DataEnvelope<{ computedBalance: number }>>(
      await ctx.authed('GET', `/api/v1/financing/vehicles/${CAR}/financing?timeZone=UTC`)
    );
    expect(financing.data.computedBalance).toBe(29137.89);
  });

  test('only people who can see the car’s financing and expenses get the schedule', async () => {
    const financingId = await seedLoan();
    await seedPayment('pay-a', financingId, 1, 57_998);

    expect((await m.coOwner.request('GET', schedulePath(financingId))).status).toBe(200);
    expect((await m.stranger.request('GET', schedulePath(financingId))).status).toBe(404);
    expect((await m.viewer.request('GET', schedulePath(financingId))).status).toBe(403);

    await overrideOn(ctx, CAR, m.coOwner, 'vehicle.expense.read', 'deny');
    expect((await m.coOwner.request('GET', schedulePath(financingId))).status).toBe(403);
    expect((await ctx.authed('GET', schedulePath('no-such-financing'))).status).toBe(404);
  });

  test('a member reads the schedule and the balance in the owner’s currency units', async () => {
    const settings = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'BHD' });
    expect(settings.status).toBe(200);
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'lease',
      provider: 'Gulf Leasing',
      originalAmount: 1000,
      termMonths: 12,
      startDate: '2024-01-15',
      paymentAmount: 100.5,
      paymentFrequency: 'monthly',
    });
    expect(res.status).toBeLessThan(300);
    const financingId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
    await seedPayment('pay-a', financingId, 1, 100_500);

    const schedule = await m.coOwner.request('GET', schedulePath(financingId));
    expect(schedule.status).toBe(200);
    expect((await json<DataEnvelope<Entry[]>>(schedule)).data).toEqual([
      {
        expenseId: 'pay-a',
        paymentNumber: 1,
        principalAmount: 100.5,
        interestAmount: 0,
        remainingBalance: 899.5,
      },
    ]);
    const financing = await m.coOwner.request(
      'GET',
      `/api/v1/financing/vehicles/${CAR}/financing?timeZone=UTC`
    );
    const body =
      await json<DataEnvelope<{ computedBalance: number; originalAmount: number }>>(financing);
    expect(financing.status).toBe(200);
    expect([body.data.originalAmount, body.data.computedBalance]).toEqual([1000, 899.5]);
  });

  test('each read is the session statement plus one financing statement', async () => {
    const financingId = await seedLoan();
    await seedPayment('pay-a', financingId, 1, 57_998);

    for (const path of [
      schedulePath(financingId),
      `/api/v1/financing/vehicles/${CAR}/financing?timeZone=UTC`,
    ]) {
      const trace = await traceRequest(() => ctx.authed('GET', path));
      expect(trace.status).toBe(200);
      expect(trace.sql, path).toHaveLength(2);
      expect(
        trace.sql.filter((q) => q.includes('from "sessions"')),
        path
      ).toHaveLength(1);
      expect(
        trace.sql.filter((q) => q.includes('from "vehicle_financing" inner join "vehicles"')),
        path
      ).toHaveLength(1);
    }
  });
});

describe('financing reads keep their contract', () => {
  const CAR = 'contract-car';
  let ctx: TestApp;
  let m: Members;

  beforeEach(async () => {
    ctx = await createTestApp();
    await seedCar(ctx, CAR);
    m = await seedMembers(ctx, CAR, 'contract');
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  const vehiclePath = `/api/v1/financing/vehicles/${CAR}/financing?timeZone=UTC`;
  const schedulePath = (id: string) => `/api/v1/financing/${id}/payments?timeZone=UTC`;

  async function seedLease(): Promise<string> {
    const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'lease',
      provider: 'Main Street Leasing',
      originalAmount: 1000,
      termMonths: 12,
      startDate: '2024-01-15',
      paymentAmount: 100.5,
      paymentFrequency: 'monthly',
    });
    expect(res.status).toBeLessThan(300);
    const financingId = (await json<DataEnvelope<{ id: string }>>(res)).data.id;
    await repos().expenses.create({
      id: 'lease-pay',
      vehicleId: CAR,
      userId: ctx.user.id,
      category: 'financial',
      date: new Date(Date.UTC(2024, 1, 15, 12)),
      expenseAmount: 10_050,
      sourceType: 'financing',
      sourceId: financingId,
    } as NewExpense);
    return financingId;
  }

  test('denying vehicle.read refuses both reads with the permission check’s 403, not a 404', async () => {
    const financingId = await seedLease();
    await overrideOn(ctx, CAR, m.coOwner, 'vehicle.read', 'deny');
    await overrideOn(ctx, CAR, m.coOwner, 'vehicle.financing.read', 'allow');
    await overrideOn(ctx, CAR, m.coOwner, 'vehicle.expense.read', 'allow');

    expect((await m.coOwner.request('GET', vehiclePath)).status).toBe(403);
    expect((await m.coOwner.request('GET', schedulePath(financingId))).status).toBe(403);
  });

  test('a co-owner reads both in the owner’s units in two statements', async () => {
    const financingId = await seedLease();

    for (const path of [vehiclePath, schedulePath(financingId)]) {
      const trace = await traceRequest(() => m.coOwner.request('GET', path));
      expect(trace.status, path).toBe(200);
      expect(trace.sql, path).toHaveLength(2);
    }
    const financing = await m.coOwner.request('GET', vehiclePath);
    expect(
      (await json<DataEnvelope<{ originalAmount: number }>>(financing)).data.originalAmount
    ).toBe(1000);
    const schedule = await m.coOwner.request('GET', schedulePath(financingId));
    expect((await json<DataEnvelope<Entry[]>>(schedule)).data[0]?.principalAmount).toBe(100.5);
  });

  interface Entry {
    principalAmount: number;
    remainingBalance: number;
  }

  test('a currency change committed after the permission check still decodes amounts at their own scale', async () => {
    const financingId = await seedLease();
    const switchToBhdFirst =
      <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const settings = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'BHD' });
        expect(settings.status).toBe(200);
        return read(...args);
      };
    const financingRepo = repos().financing;
    const forVehicle = spyOn(financingRepo, 'findByVehicleIdWithBalance');
    forVehicle.mockImplementationOnce(
      switchToBhdFirst(financingRepo.findByVehicleIdWithBalance.bind(financingRepo))
    );

    const financing = await ctx.authed('GET', vehiclePath);
    forVehicle.mockRestore();

    expect(financing.status).toBe(200);
    expect(
      (await json<DataEnvelope<{ originalAmount: number }>>(financing)).data.originalAmount
    ).toBe(1000);

    await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'USD' });
    const withPayments = spyOn(financingRepo, 'findWithPayments');
    withPayments.mockImplementationOnce(
      switchToBhdFirst(financingRepo.findWithPayments.bind(financingRepo))
    );

    const schedule = await ctx.authed('GET', schedulePath(financingId));
    withPayments.mockRestore();

    expect(schedule.status).toBe(200);
    expect((await json<DataEnvelope<Entry[]>>(schedule)).data[0]).toMatchObject({
      principalAmount: 100.5,
      remainingBalance: 899.5,
    });
  });

  test('a car with several financings keeps the row each read and the replace selected before', async () => {
    const terms = {
      vehicleId: CAR,
      financingType: 'loan',
      provider: 'Lender',
      termMonths: 12,
      startDate: new Date(Date.UTC(2024, 0, 15)),
      paymentAmount: 10_000,
      isActive: false,
    };
    await repos().financing.create({ ...terms, id: 'z-first', originalAmount: 100_000 });
    await repos().financing.create({ ...terms, id: 'a-second', originalAmount: 50_000 });

    const read = await ctx.authed('GET', vehiclePath);
    const readBody = await json<DataEnvelope<{ id: string; originalAmount: number }>>(read);
    expect(read.status).toBe(200);
    expect([readBody.data.id, readBody.data.originalAmount]).toEqual(['z-first', 1000]);

    const detail = await ctx.authed('GET', `/api/v1/vehicles/${CAR}`);
    const detailBody = await json<DataEnvelope<{ financing: { id: string } | null }>>(detail);
    expect(detail.status).toBe(200);
    expect(detailBody.data.financing?.id).toBe('a-second');

    const write = await ctx.authed('POST', `/api/v1/financing/vehicles/${CAR}/financing`, {
      financingType: 'loan',
      provider: 'Lender',
      originalAmount: 1200,
      termMonths: 12,
      startDate: '2024-01-15',
      paymentAmount: 100,
    });
    const writeBody = await json<DataEnvelope<{ id: string }>>(write);
    expect(write.status, JSON.stringify(writeBody)).toBe(200);
    expect(writeBody.data.id).toBe('z-first');
    expect((await repos().financing.findById('a-second'))?.originalAmount).toBe(50_000);
  });
});
