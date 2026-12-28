import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { purgeAccount } from '../deletion-purge';

const LOCKING = /\bfor (share|update|no key update|key share)\)?(?:\s+select\b.*)?$/i;
const FIRST_TABLE = /from "(\w+)"/i;

function lockedTables(statements: readonly string[]): string[] {
  return statements.flatMap((statement) => {
    const match = LOCKING.exec(statement);
    const strength = match?.[1]?.toLowerCase();
    const table = FIRST_TABLE.exec(statement)?.[1];
    return strength && table ? [`${table} ${strength}`] : [];
  });
}

describe.skipIf(ACTIVE_DIALECT !== 'pg')('the purge takes its row locks in one order', () => {
  let ctx: TestApp;
  const spies: { mockRestore: () => void }[] = [];

  beforeEach(async () => {
    ctx = await createTestApp();
  }, SETUP_TIMEOUT_MS);

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    return ctx.close();
  });

  test('preferences, then its cars for update in one statement, the cars it added expenses on for no key update by id, its shares, its storage, its roles and reminders, then the account and its sessions, and no expense rows', async () => {
    await seedCar(ctx, 'lock-order-car-b');
    await seedCar(ctx, 'lock-order-car-a');
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('lock-order-owner', 'lock-order-owner@test.invalid', 'Owner')"
    );
    for (const car of ['lock-order-owned-b', 'lock-order-owned-a']) {
      await seedCar(ctx, car, 'lock-order-owner');
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) VALUES (?, ?, 'lock-order-owner', ?, 'misc', 1767225600, 1000)",
        [`${car}-expense`, car, ctx.user.id]
      );
    }
    const due = Math.floor(Date.now() / 1000) - 60;
    await ctx.sql.run(
      'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
      [due - 604_800, due, ctx.user.id]
    );

    const { result, live } = await traceStatements(() =>
      purgeAccount(ctx.user.id, new Date(due * 1000))
    );

    expect(result).toBe('purged');
    expect(lockedTables(live.sent)).toEqual([
      'user_preferences share',
      'vehicles update',
      'vehicles no key update',
      'vehicle_shares share',
      'user_providers update',
      'roles update',
      'reminders update',
      'users update',
      'sessions update',
    ]);
    const carLocks = live.sent.filter((statement) =>
      lockedTables([statement]).includes('vehicles update')
    );
    expect(carLocks).toHaveLength(1);
    expect(carLocks[0]).toMatch(/order by "vehicles"."id"/i);
    const authoredCarLocks = live.sent.filter((statement) =>
      lockedTables([statement]).includes('vehicles no key update')
    );
    expect(authoredCarLocks).toHaveLength(1);
    expect(authoredCarLocks[0]).toMatch(
      /"vehicles"."id" in \(\$\d+, \$\d+\) order by "vehicles"."id" for no key update/i
    );
  });

  test('a single-car booking claims its reminder only after it holds the car, the order the purge takes them in', async () => {
    await seedCar(ctx, 'lock-order-car');
    const due = Math.floor(Date.now() / 1000) - 86_400;
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, expense_amount, expense_category) VALUES ('lock-order-reminder', ?, 'Tax', 'expense', 'monthly', ?, ?, 1000, 'misc')",
      [ctx.user.id, due, due]
    );
    await ctx.sql.run(
      "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('lock-order-reminder', 'lock-order-car')"
    );

    const { result, live } = await traceStatements(() =>
      ctx.authed('POST', '/api/v1/reminders/trigger')
    );

    expect(result.status).toBe(200);
    const claims = live.sent.filter((statement) => /^update "reminders"/i.test(statement));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatch(/from "vehicles" where .* for key share\) as held_cars\) >= 0/i);
  });

  test('a mileage booking claims its reminder only after it holds the car, the order the purge takes them in', async () => {
    await seedCar(ctx, 'lock-order-mileage-car');
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage, last_service_odometer, next_due_odometer, start_date, next_due_date, expense_amount, expense_category) VALUES ('lock-order-mileage', ?, 'Oil', 'expense', 'custom', 'mileage', 5000, 30000, 35000, 0, NULL, 1000, 'misc')",
      [ctx.user.id]
    );
    await ctx.sql.run(
      "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('lock-order-mileage', 'lock-order-mileage-car')"
    );
    await ctx.sql.run(
      "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES ('lock-order-reading', 'lock-order-mileage-car', ?, 35200, ?)",
      [ctx.user.id, Math.floor(Date.now() / 1000) - 3600]
    );

    const { result, live } = await traceStatements(() =>
      ctx.authed('POST', '/api/v1/reminders/trigger')
    );

    expect(result.status).toBe(200);
    const body = (await result.json()) as { data: { createdExpenses: unknown[] } };
    expect(body.data.createdExpenses).toHaveLength(1);
    const firstOnTheReminder = live.sent.find((statement) =>
      /^update "reminders"/i.test(statement)
    );
    expect(firstOnTheReminder).toMatch(
      /from "vehicles" where .* for key share\) as held_cars\) >= 0/i
    );
  });

  async function dueMileageReminder(id: string, type: 'expense' | 'notification', car: string) {
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage, last_service_odometer, next_due_odometer, start_date, next_due_date, expense_amount, expense_category) VALUES (?, ?, 'Oil', ?, 'custom', 'mileage', 5000, 30000, 35000, 0, NULL, 1000, 'misc')",
      [id, ctx.user.id, type]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      car,
    ]);
    await ctx.sql.run(
      'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 35200, ?)',
      [`${id}-reading`, car, ctx.user.id, Math.floor(Date.now() / 1000) - 3600]
    );
  }

  async function triggerTraced() {
    const { result, live } = await traceStatements(() =>
      ctx.authed('POST', '/api/v1/reminders/trigger')
    );
    expect(result.status).toBe(200);
    const body = (await result.json()) as {
      data: { createdExpenses: Array<{ vehicleId: string }>; notifications: unknown[] };
    };
    const claim = live.sent.find((statement) => /^update "reminders"/i.test(statement));
    return { body: body.data, claim };
  }

  test('a mileage booking holds the car it books on, read before its claim, not the car the reminder links to by then', async () => {
    await seedCar(ctx, 'lock-order-booked-car');
    await seedCar(ctx, 'lock-order-moved-car');
    await dueMileageReminder('lock-order-moved', 'expense', 'lock-order-booked-car');
    const repo = repos().reminders;
    const original = repo.stillDueAt.bind(repo);
    spies.push(
      spyOn(repo, 'stillDueAt').mockImplementation(async (...args) => {
        await ctx.sql.run(
          "UPDATE reminder_vehicles SET vehicle_id = 'lock-order-moved-car' WHERE reminder_id = 'lock-order-moved'"
        );
        return original(...args);
      })
    );

    const { body, claim } = await triggerTraced();

    expect(body.createdExpenses.map((expense) => expense.vehicleId)).toEqual([
      'lock-order-booked-car',
    ]);
    expect(claim).toMatch(
      /from "vehicles" where "vehicles"."id" in \(\$\d+\) order by "vehicles"."id" for key share\) as held_cars\) >= 0/i
    );
    expect(claim).not.toMatch(/reminder_vehicles/i);
  });

  test('a notification-only mileage reminder claims without holding its car, since it books nothing on it', async () => {
    await seedCar(ctx, 'lock-order-notify-car');
    await dueMileageReminder('lock-order-notify', 'notification', 'lock-order-notify-car');

    const { body, claim } = await triggerTraced();

    expect(body.notifications).toHaveLength(1);
    expect(body.createdExpenses).toEqual([]);
    expect(claim).toBeDefined();
    expect(claim).not.toMatch(/held_cars/i);
  });
});
