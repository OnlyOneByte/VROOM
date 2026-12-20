import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rawJsonValue } from '../../../db/dialect';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import { reminderTriggerService } from '../../reminders/trigger-service';
import { backupService } from '../backup';
import { restoreService } from '../restore';
import { splitWithinLinks } from '../restore-handed-over';

let ctx: TestApp;
let given: string;
let kept: string;
let member: Invitee;

async function addExpense(vehicleId: string, request = ctx.authed): Promise<string> {
  const res = await request('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'misc',
    expenseAmount: 25,
    date: '2026-03-01T00:00:00.000Z',
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function handOver(oldOwnerStays = false): Promise<void> {
  const res = await ctx.authed('POST', '/api/v1/transfers', {
    vehicleId: given,
    toUserId: member.id,
    oldOwnerStays,
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  const accepted = await member.request('POST', `/api/v1/transfers/${body.data.id}/accept`);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
}

async function carRows(vehicleId: string) {
  return {
    car: await ctx.sql.all('SELECT user_id FROM vehicles WHERE id = ?', [vehicleId]),
    expenses: await ctx.sql.all(
      'SELECT id, user_id FROM expenses WHERE vehicle_id = ? ORDER BY id',
      [vehicleId]
    ),
  };
}

beforeEach(async () => {
  ctx = await createTestApp();
  given = await seedVehicle(ctx, { nickname: 'Blue Fit' });
  kept = await seedVehicle(ctx, { nickname: 'Red Civic' });
  member = await createInvitee(ctx, 'restore-member', 'Sam');
  await shareCar(ctx, given, member, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

describe('restoring a backup taken before a car was handed over', () => {
  for (const mode of ['replace', 'merge'] as const) {
    test(`${mode} skips the handed-over car and restores the rest`, async () => {
      const givenExpense = await addExpense(given);
      await addExpense(kept);
      const zip = await backupService.exportAsZip(ctx.user.id);
      await handOver();
      const before = await carRows(given);

      const result = await restoreService.restoreFromBackup(ctx.user.id, zip, mode);

      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.skipped?.handedOverCars).toEqual([{ id: given, name: 'Blue Fit' }]);
      expect(await carRows(given)).toEqual(before);
      expect(before.expenses).toEqual([{ id: givenExpense, user_id: member.id }]);
      expect((await carRows(kept)).car).toEqual([{ user_id: ctx.user.id }]);
    });
  }

  test("the handed-over car's records stay out while the rest come back", async () => {
    const run = (query: string, params: (string | number)[]) => ctx.sql.run(query, params);
    const me = ctx.user.id;
    await run(
      'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 1000, 1717200000)',
      ['odo-given', given, me]
    );
    await run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('ph-given', ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 4)",
      [me, given]
    );
    await run(
      "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date) VALUES ('trip-given', ?, ?, 1000, 1100, 'business', 1717200000)",
      [given, me]
    );
    await run("INSERT INTO insurance_policies (id, user_id, company) VALUES ('pol', ?, 'Mutual')", [
      me,
    ]);
    await run(
      "INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES ('term', 'pol', 1717200000, 1748736000)",
      []
    );
    for (const car of [given, kept]) {
      await run("INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES ('term', ?)", [
        car,
      ]);
    }
    await run(
      "INSERT INTO insurance_claims (id, policy_id, term_id, vehicle_id, claim_date, claim_type) VALUES ('claim', 'pol', 'term', ?, 1717200000, 'collision')",
      [given]
    );
    for (const [reminder, cars] of [
      ['rem-given', [given]],
      ['rem-both', [given, kept]],
    ] as const) {
      await run(
        "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES (?, ?, 'Oil', 'notification', 'monthly', 1717200000)",
        [reminder, me]
      );
      for (const car of cars) {
        await run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
          reminder,
          car,
        ]);
      }
    }
    const zip = await backupService.exportAsZip(me);
    await handOver();
    const theirs = async () => ({
      odometer: await ctx.sql.all('SELECT user_id FROM odometer_entries WHERE id = ?', [
        'odo-given',
      ]),
      photo: await ctx.sql.all('SELECT user_id FROM photos WHERE id = ?', ['ph-given']),
      trip: await ctx.sql.all('SELECT user_id FROM trips WHERE id = ?', ['trip-given']),
    });
    const before = await theirs();

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await theirs()).toEqual(before);
    expect(
      await ctx.sql.all("SELECT vehicle_id FROM insurance_term_vehicles WHERE term_id = 'term'")
    ).toEqual([{ vehicle_id: kept }]);
    expect(await ctx.sql.all("SELECT vehicle_id FROM insurance_claims WHERE id = 'claim'")).toEqual(
      [{ vehicle_id: null }]
    );
    expect(
      await ctx.sql.all(
        'SELECT vehicle_id FROM reminder_vehicles r JOIN reminders m ON m.id = r.reminder_id WHERE m.user_id = ? ORDER BY vehicle_id',
        [me]
      )
    ).toEqual([{ vehicle_id: kept }]);
  });

  test('a shared reminder restored from the backup only books onto the cars it still covers', async () => {
    const me = ctx.user.id;
    const created = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Shared insurance',
      type: 'expense',
      expenseCategory: 'financial',
      frequency: 'monthly',
      startDate: '2026-01-01T00:00:00.000Z',
      vehicleIds: [given, kept],
      expenseAmount: 100,
      expenseSplitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: given, amount: 60.25 },
          { vehicleId: kept, amount: 39.75 },
        ],
      },
    });
    const body = await json<DataEnvelope<{ reminder: { id: string } }>>(created);
    expect(created.status, JSON.stringify(body)).toBe(201);
    const id = body.data.reminder.id;
    const zip = await backupService.exportAsZip(me);
    await handOver();

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    await reminderTriggerService.processOverdueReminders(
      me,
      'UTC',
      new Date('2026-03-15T00:00:00Z')
    );

    const stored = (await ctx.sql.get(
      'SELECT expense_amount, expense_split_config FROM reminders WHERE id = ?',
      [id]
    )) as { expense_amount: number; expense_split_config: unknown };
    expect(stored.expense_amount).toBe(3975);
    expect(rawJsonValue(stored.expense_split_config)).toBeNull();
    expect(
      await ctx.sql.all('SELECT id FROM expenses WHERE vehicle_id = ? AND user_id = ?', [given, me])
    ).toEqual([]);
    const booked = await ctx.sql.all('SELECT id FROM expenses WHERE vehicle_id = ?', [kept]);
    expect(booked.length).toBeGreaterThan(0);
  });

  test('a reminder whose split is unreadable is restored without the split', async () => {
    const me = ctx.user.id;
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_amount, expense_split_config) VALUES ('rem-bad', ?, 'Wash', 'expense', 'monthly', 1717200000, 2000, ?)",
      [me, JSON.stringify({ method: 'even' })]
    );
    await ctx.sql.run(
      "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('rem-bad', ?)",
      [kept]
    );
    const zip = await backupService.exportAsZip(me);

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    const stored = (await ctx.sql.get(
      "SELECT expense_amount, expense_split_config FROM reminders WHERE id = 'rem-bad'"
    )) as { expense_amount: number; expense_split_config: unknown };
    expect(stored.expense_amount).toBe(2000);
    expect(rawJsonValue(stored.expense_split_config)).toBeNull();
  });

  test('every unreadable split shape is dropped and the rest of the row kept', () => {
    const splits: unknown[] = [
      '{not json',
      '{"method":"even"}',
      '{"method":"absolute"}',
      '{"method":"weird","vehicleIds":["a","b"]}',
      { method: 'percentage', allocations: 'a' },
    ];
    for (const split of splits) {
      const row = { id: 'r', expenseAmount: 500, expenseSplitConfig: split };
      expect(splitWithinLinks(row, ['a', 'b']), JSON.stringify(split)).toEqual({
        id: 'r',
        expenseAmount: 500,
        expenseSplitConfig: null,
      });
    }
  });

  test('a split naming a car the reminder does not cover is narrowed on restore', async () => {
    const me = ctx.user.id;
    const split = JSON.stringify({ method: 'even', vehicleIds: [given, kept] });
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_amount, expense_split_config) VALUES ('rem-wide', ?, 'Wash', 'expense', 'monthly', 1717200000, 2000, ?)",
      [me, split]
    );
    await ctx.sql.run(
      "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('rem-wide', ?)",
      [kept]
    );
    const zip = await backupService.exportAsZip(me);

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    const stored = (await ctx.sql.get(
      "SELECT expense_split_config FROM reminders WHERE id = 'rem-wide'"
    )) as { expense_split_config: unknown };
    expect(rawJsonValue(stored.expense_split_config)).toBeNull();
  });

  test('a reminder whose split names a car it does not cover books nothing', async () => {
    const me = ctx.user.id;
    const split = JSON.stringify({ method: 'even', vehicleIds: [given, kept] });
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode, start_date, next_due_date, is_active, expense_category, expense_amount, expense_split_config) VALUES ('rem-off', ?, 'Wash', 'expense', 'automatic', 'monthly', 'time', 1767225600, 1767225600, TRUE, 'misc', 2000, ?)",
      [me, split]
    );
    await ctx.sql.run(
      "INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES ('rem-off', ?)",
      [kept]
    );

    await reminderTriggerService.processOverdueReminders(
      me,
      'UTC',
      new Date('2026-01-15T00:00:00Z')
    );

    expect(await ctx.sql.all("SELECT id FROM expenses WHERE source_id = 'rem-off'")).toEqual([]);
  });

  test('a split expense keeps a total that matches the legs that come back', async () => {
    const me = ctx.user.id;
    for (const [leg, car] of [
      ['leg-given', given],
      ['leg-kept', kept],
    ] as const) {
      await ctx.sql.run(
        `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup, group_id, group_total, split_method)
         VALUES (?, ?, ?, 'maintenance', 1600000000, 5000, FALSE, 'restore-group', 10000, 'even')`,
        [leg, car, me]
      );
    }
    const zip = await backupService.exportAsZip(me);
    await handOver();

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(
      await ctx.sql.all("SELECT id, group_total FROM expenses WHERE group_id = 'restore-group'")
    ).toEqual([{ id: 'leg-kept', group_total: 5000 }]);
  });

  test("the old owner's photo left on a handed-over car survives a full restore", async () => {
    const me = ctx.user.id;
    const zip = await backupService.exportAsZip(me);
    await handOver();
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('ph-left', ?, 'vehicle', ?, 'b.jpg', 'image/jpeg', 4)",
      [me, given]
    );

    const result = await restoreService.restoreFromBackup(me, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await ctx.sql.all("SELECT user_id FROM photos WHERE id = 'ph-left'")).toEqual([
      { user_id: me },
    ]);
  });

  test('a car handed over and handed back is restored', async () => {
    await addExpense(given);
    const zip = await backupService.exportAsZip(ctx.user.id);
    await handOver(true);
    const res = await member.request('POST', '/api/v1/transfers', {
      vehicleId: given,
      toUserId: ctx.user.id,
    });
    const body = await json<DataEnvelope<{ id: string }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect((await ctx.authed('POST', `/api/v1/transfers/${body.data.id}/accept`)).status).toBe(200);

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(result.skipped?.handedOverCars).toBeUndefined();
    expect((await carRows(given)).car).toEqual([{ user_id: ctx.user.id }]);
  });
});
