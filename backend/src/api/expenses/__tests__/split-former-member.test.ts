import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import * as rowLocks from '../../../db/row-locks';
import { traceStatements } from '../../../db/statement-count';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import { purgeAccount } from '../../auth/deletion-purge';

const CARS = ['marker-car-a', 'marker-car-b', 'marker-car-c'];
const GROUP = 'marker-split';
const SPENT_ON = 1767225600;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  for (const car of CARS) await seedCar(ctx, car);
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function splitOnTwoCars(author: string | null): Promise<void> {
  for (const car of CARS.slice(0, 2)) {
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, group_id, group_total, split_method) VALUES (?, ?, ?, ?, 'maintenance', ?, 4200, ?, 8400, 'even')",
      [`${car}-leg`, car, ctx.user.id, author, SPENT_ON, GROUP]
    );
  }
}

async function purgedSecond(userId: string): Promise<number> {
  const due = Math.floor(Date.now() / 1000);
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [due - WEEK_SECONDS, due, userId]
  );
  expect(await purgeAccount(userId, new Date(due * 1000))).toBe('purged');
  return due;
}

interface Credit {
  vehicle: string;
  by: string | null;
  deletedAt: number | null;
}

async function credits(): Promise<Credit[]> {
  const rows = await ctx.sql.all<{
    vehicle: string;
    by: string | null;
    deleted_at: number | string | null;
  }>(
    'SELECT vehicle_id AS vehicle, created_by AS by, created_by_deleted_at AS deleted_at FROM expenses WHERE group_id = ? ORDER BY vehicle_id',
    [GROUP]
  );
  return rows.map(({ vehicle, by, deleted_at }) => ({
    vehicle,
    by,
    deletedAt: deleted_at == null ? null : Number(deleted_at),
  }));
}

async function editOntoEveryCar(): Promise<void> {
  const res = await ctx.authed('PUT', `/api/v1/expenses/split/${GROUP}`, {
    splitConfig: { method: 'even', vehicleIds: CARS },
    totalAmount: 84,
  });
  const body = await json<DataEnvelope<{ siblings: unknown[] }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.data.siblings).toHaveLength(CARS.length);
}

describe('a split edit on a split a former member added', () => {
  test('credits the leg it adds to the former member too', async () => {
    const former = await createInvitee(ctx, 'marker-former-member');
    await splitOnTwoCars(former.id);
    const deletedAt = await purgedSecond(former.id);

    await editOntoEveryCar();

    expect(await credits()).toEqual(CARS.map((vehicle) => ({ vehicle, by: null, deletedAt })));
  });

  test("leaves the leg it adds to the owner's own split without the marker", async () => {
    await splitOnTwoCars(null);

    await editOntoEveryCar();

    expect(await credits()).toEqual(
      CARS.map((vehicle) => ({ vehicle, by: null, deletedAt: null }))
    );
  });

  test('copies the marker from a later leg when the first leg has none, even when the edit removes the marked leg', async () => {
    const [first, marked, added] = CARS as [string, string, string];
    const deletedAt = SPENT_ON + WEEK_SECONDS;
    for (const [car, createdAt, marker] of [
      [first, SPENT_ON, null],
      [marked, SPENT_ON + 60, deletedAt],
    ] as const) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, created_by, created_by_deleted_at, category, date, expense_amount, group_id, group_total, split_method, created_at) VALUES (?, ?, ?, NULL, ?, 'maintenance', ?, 4200, ?, 8400, 'even', ?)",
        [`${car}-leg`, car, ctx.user.id, marker, SPENT_ON, GROUP, createdAt]
      );
    }

    const res = await ctx.authed('PUT', `/api/v1/expenses/split/${GROUP}`, {
      splitConfig: { method: 'even', vehicleIds: [first, added] },
      totalAmount: 84,
    });

    expect(res.status).toBe(200);
    expect(await credits()).toEqual([
      { vehicle: first, by: null, deletedAt: null },
      { vehicle: added, by: null, deletedAt },
    ]);
  });

  test('keeps a member author on the leg it adds while the member stays', async () => {
    const member = await createInvitee(ctx, 'marker-staying-member');
    await splitOnTwoCars(member.id);

    await editOntoEveryCar();

    expect(await credits()).toEqual(
      CARS.map((vehicle) => ({ vehicle, by: member.id, deletedAt: null }))
    );
  });
});

describe.skipIf(ACTIVE_DIALECT !== 'pg')('the split edit and the purge meet on the cars', () => {
  test('the edit holds its cars for no key update, which waits on the share the purge takes, before its legs and without the account row', async () => {
    const former = await createInvitee(ctx, 'marker-edit-lock-member');
    await splitOnTwoCars(former.id);

    const { live } = await traceStatements(() => editOntoEveryCar());

    const legLock = live.sent.find((statement) => /locked_cars/.test(statement));
    expect(legLock).toMatch(
      /locked_cars as \(select 1 from "vehicles" where .* order by "vehicles"."id" for no key update\)/i
    );
    expect(legLock).toMatch(/from "expenses" where .* for update$/i);
    expect(legLock).not.toMatch(/from "users"/i);
  });
});

describe('the locks the purge takes ahead of the account', () => {
  test('hold the cars with an expense the leaver added, by id, after the preferences and before the provider rows, and never the expense rows', async () => {
    const former = await createInvitee(ctx, 'marker-lock-member');
    await splitOnTwoCars(former.id);
    const pg = new PgDialect();
    const taken: { strength: string; text: string }[] = [];
    const unspied = rowLocks.lockAll;
    const spy = spyOn(rowLocks, 'lockAll').mockImplementation(async (db, targets) => {
      for (const { strength, rows } of targets) {
        taken.push({ strength, text: pg.sqlToQuery(rows).sql });
      }
      return unspied(db, targets);
    });
    try {
      await purgedSecond(former.id);
    } finally {
      spy.mockRestore();
    }

    const lockedTable = (text: string) => /^select 1 from "(\w+)"/.exec(text)?.[1];
    expect(taken.map(({ strength, text }) => [strength, lockedTable(text)])).toEqual([
      ['share', 'user_preferences'],
      ['update', 'vehicles'],
      ['share', 'vehicles'],
      ['share', 'vehicle_shares'],
      ['update', 'user_providers'],
      ['update', 'roles'],
      ['update', 'reminders'],
      ['update', 'sessions'],
    ]);
    const authoredCars = taken[2]?.text ?? '';
    expect(authoredCars).toContain('"expenses"."created_by" = $');
    expect(authoredCars).toEndWith('order by "vehicles"."id"');
  });
});
