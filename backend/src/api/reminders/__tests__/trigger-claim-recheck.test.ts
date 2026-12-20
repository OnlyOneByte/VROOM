import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppHandle } from '../../../db/handle';
import { reminders, vehicles } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import type { ClaimExpectation } from '../claim-expectation';
import { addOdometerReading, seedMileageReminder } from './_helpers';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedSplitReminder(): Promise<{ reminderId: string; cars: string[] }> {
  const a = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
  const b = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2022 });
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Shared insurance',
    type: 'expense',
    frequency: 'monthly',
    startDate: '2024-01-15T00:00:00.000Z',
    vehicleIds: [a, b],
    expenseCategory: 'financial',
    expenseAmount: 100,
    expenseSplitConfig: { method: 'even', vehicleIds: [a, b] },
  });
  const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { reminderId: body.data.reminder.id, cars: [a, b].sort() };
}

function beforeEachClaim(change: (tx: AppHandle, reminderId: string) => Promise<unknown>) {
  const repo = repos().reminders;
  const original = repo.claimPeriod.bind(repo);
  const seen: ClaimExpectation[] = [];
  const spy = spyOn(repo, 'claimPeriod').mockImplementation(async (tx, id, ...rest) => {
    seen.push(rest[3]);
    await change(tx, id);
    return original(tx, id, ...rest);
  });
  return { seen, restore: () => spy.mockRestore() };
}

async function trigger(): Promise<unknown[]> {
  const res = await ctx.authed('POST', '/api/v1/reminders/trigger');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<{ createdExpenses: unknown[] }>>(res)).data.createdExpenses;
}

async function bookedFor(reminderId: string): Promise<number> {
  const row = (await ctx.sql.get(
    "SELECT COUNT(*) AS n FROM expenses WHERE source_type = 'reminder' AND source_id = ?",
    [reminderId]
  )) as { n: number };
  return Number(row.n);
}

describe('reminder trigger period claim', () => {
  test('the claim expects the owner, split setting and split cars the trigger read', async () => {
    const { reminderId, cars } = await seedSplitReminder();
    const claims = beforeEachClaim(async () => {});
    try {
      expect((await trigger()).length).toBeGreaterThan(0);
    } finally {
      claims.restore();
    }
    const [first] = claims.seen;
    expect(first?.ownerId).toBe(ctx.user.id);
    expect(first?.splitConfig).toEqual({ method: 'even', vehicleIds: expect.any(Array) });
    expect([...(first?.cars ?? [])].sort()).toEqual(cars);
    expect(await bookedFor(reminderId)).toBeGreaterThan(0);
  });

  test('a reminder that changed owners after the trigger read it books nothing', async () => {
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'U2')"
    );
    const { reminderId, cars } = await seedSplitReminder();
    const claims = beforeEachClaim(async (tx, id) => {
      await tx.update(vehicles).set({ userId: 'u2' }).where(inArray(vehicles.id, cars));
      await tx.update(reminders).set({ userId: 'u2' }).where(eq(reminders.id, id));
    });
    try {
      expect(await trigger()).toEqual([]);
    } finally {
      claims.restore();
    }
    expect(claims.seen.length).toBe(1);
    expect(await bookedFor(reminderId)).toBe(0);
  });

  test('a reminder whose split setting changed after the trigger read it books nothing', async () => {
    const { reminderId, cars } = await seedSplitReminder();
    const claims = beforeEachClaim((tx, id) =>
      tx
        .update(reminders)
        .set({ expenseSplitConfig: { method: 'even', vehicleIds: cars.slice(0, 1) } })
        .where(eq(reminders.id, id))
    );
    try {
      expect(await trigger()).toEqual([]);
    } finally {
      claims.restore();
    }
    expect(claims.seen.length).toBe(1);
    expect(await bookedFor(reminderId)).toBe(0);
  });
});

describe('other reminder claim paths', () => {
  test.if(ACTIVE_DIALECT === 'pg')(
    'a notification reminder that changed owners before its one-statement booking books nothing',
    async () => {
      await ctx.sql.run(
        "INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'U2')"
      );
      const car = await seedVehicle(ctx);
      const res = await ctx.authed('POST', '/api/v1/reminders', {
        name: 'Parking permit',
        type: 'notification',
        frequency: 'monthly',
        startDate: '2024-01-15T00:00:00.000Z',
        vehicleIds: [car],
      });
      const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
      expect(res.status, JSON.stringify(body)).toBe(201);
      const reminderId = body.data.reminder.id;
      const repo = repos().reminders;
      const original = repo.claimAndNotify.bind(repo);
      let calls = 0;
      const spy = spyOn(repo, 'claimAndNotify').mockImplementation(async (...args) => {
        calls += 1;
        await appContext()
          .asyncDb.update(reminders)
          .set({ userId: 'u2' })
          .where(eq(reminders.id, reminderId));
        return original(...args);
      });
      try {
        expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
      } finally {
        spy.mockRestore();
      }
      expect(calls).toBeGreaterThan(0);
      const row = (await ctx.sql.get(
        'SELECT COUNT(*) AS n FROM reminder_notifications WHERE reminder_id = ?',
        [reminderId]
      )) as { n: number };
      expect(Number(row.n)).toBe(0);
    }
  );

  test('a mileage expense reminder whose split setting changed before its recheck books nothing', async () => {
    const a = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const b = await seedVehicle(ctx, { make: 'Mazda', model: '3', year: 2022 });
    await seedMileageReminder(ctx, 'rem-split', a, 10000);
    await appContext()
      .asyncDb.update(reminders)
      .set({
        type: 'expense',
        expenseAmount: 8000,
        expenseCategory: 'maintenance',
        expenseSplitConfig: { method: 'even', vehicleIds: [a] },
      })
      .where(eq(reminders.id, 'rem-split'));
    const repo = repos().reminders;
    const original = repo.stillDueAt.bind(repo);
    let calls = 0;
    const spy = spyOn(repo, 'stillDueAt').mockImplementation(async (...args) => {
      calls += 1;
      await appContext()
        .asyncDb.update(reminders)
        .set({ expenseSplitConfig: { method: 'even', vehicleIds: [a, b] } })
        .where(eq(reminders.id, 'rem-split'));
      return original(...args);
    });
    try {
      await addOdometerReading(ctx, a, 10200);
      expect(await trigger()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBeGreaterThan(0);
    expect(await bookedFor('rem-split')).toBe(0);
  });
});
