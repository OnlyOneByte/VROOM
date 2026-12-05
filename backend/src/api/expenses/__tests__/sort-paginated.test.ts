import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NewExpense } from '../../../db/schema';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { ExpenseRepository } from '../repository';

let testDb: TestDatabase;
let repo: ExpenseRepository;

const USER_A = 'user-a';
const USER_B = 'user-b';
const VEHICLE_A = 'veh-a';
const VEHICLE_B = 'veh-b';

async function seed(): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_A}', 'a@test.invalid', 'A'), ('${USER_B}', 'b@test.invalid', 'B')`
  );
  await testDb.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_A}', '${USER_A}', 'Toyota', 'Camry', 2022), ('${VEHICLE_B}', '${USER_B}', 'Honda', 'Civic', 2021)`
  );
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new ExpenseRepository(testDb.asyncDb);
  await seed();
});

afterEach(() => {
  testDb.close();
});

function input(overrides: Partial<NewExpense>): NewExpense {
  return {
    vehicleId: VEHICLE_A,
    userId: USER_A,
    category: 'fuel',
    date: new Date('2026-01-15'),
    expenseAmount: 4250,
    ...overrides,
  } as NewExpense;
}

describe('findPaginated sort', () => {
  test('sort by amount desc surfaces the GLOBAL max on page 1 (not just the page max)', async () => {
    for (let i = 0; i < 25; i++) {
      await repo.create(input({ expenseAmount: 10 + i, date: new Date(2026, 0, 28 - i) }));
    }
    await repo.create(input({ expenseAmount: 999999, date: new Date(2020, 0, 1) }));

    const byDate = await repo.findPaginated({ userId: USER_A, limit: 20, offset: 0 });
    expect(byDate.data.some((e) => e.expenseAmount === 999999)).toBe(false);

    const byAmount = await repo.findPaginated({
      userId: USER_A,
      sortBy: 'amount',
      sortDir: 'desc',
      limit: 20,
      offset: 0,
    });
    expect(byAmount.data[0]?.expenseAmount).toBe(999999);
    expect(byAmount.totalCount).toBe(26);
  });

  test('sort by amount asc puts the smallest first', async () => {
    await repo.create(input({ expenseAmount: 500 }));
    await repo.create(input({ expenseAmount: 25 }));
    await repo.create(input({ expenseAmount: 75 }));

    const asc = await repo.findPaginated({ userId: USER_A, sortBy: 'amount', sortDir: 'asc' });
    expect(asc.data.map((e) => e.expenseAmount)).toEqual([25, 75, 500]);
  });

  test('sort by category orders alphabetically', async () => {
    await repo.create(input({ category: 'maintenance' }));
    await repo.create(input({ category: 'fuel' }));
    await repo.create(input({ category: 'insurance' }));

    const asc = await repo.findPaginated({ userId: USER_A, sortBy: 'category', sortDir: 'asc' });
    expect(asc.data.map((e) => e.category)).toEqual(['fuel', 'insurance', 'maintenance']);
  });

  test('default sort (no sortBy) is date desc — backward compatible', async () => {
    await repo.create(input({ date: new Date(2026, 0, 1), description: 'old' }));
    await repo.create(input({ date: new Date(2026, 5, 1), description: 'new' }));
    await repo.create(input({ date: new Date(2026, 2, 1), description: 'mid' }));

    const def = await repo.findPaginated({ userId: USER_A });
    expect(def.data.map((e) => e.description)).toEqual(['new', 'mid', 'old']);
  });

  test('stable id tiebreaker — paginating equal-amount rows never drops or duplicates', async () => {
    for (let i = 0; i < 30; i++) {
      await repo.create(input({ expenseAmount: 50, description: `tie ${i}` }));
    }
    const opts = { userId: USER_A, sortBy: 'amount' as const, sortDir: 'desc' as const };
    const page1 = await repo.findPaginated({ ...opts, limit: 20, offset: 0 });
    const page2 = await repo.findPaginated({ ...opts, limit: 20, offset: 20 });

    const ids = [...page1.data, ...page2.data].map((e) => e.id);
    const unique = new Set(ids);
    expect(page1.data).toHaveLength(20);
    expect(page2.data).toHaveLength(10);
    expect(unique.size).toBe(30);
  });

  test("sort is user-scoped — never returns another user's rows", async () => {
    await repo.create(input({ userId: USER_A, vehicleId: VEHICLE_A, expenseAmount: 100 }));
    await repo.create(input({ userId: USER_B, vehicleId: VEHICLE_B, expenseAmount: 999 }));

    const a = await repo.findPaginated({ userId: USER_A, sortBy: 'amount', sortDir: 'desc' });
    expect(a.totalCount).toBe(1);
    expect(a.data.every((e) => e.userId === USER_A)).toBe(true);
  });
});

describe('findPaginated category filter', () => {
  test('category filter spans ALL pages, not just the current slice', async () => {
    for (let i = 0; i < 25; i++) {
      await repo.create(input({ category: 'fuel', date: new Date(2026, 0, 27 - i) }));
    }
    await repo.create(
      input({ category: 'maintenance', date: new Date(2020, 0, 1), description: 'rare maint' })
    );

    const res = await repo.findPaginated({
      userId: USER_A,
      category: 'maintenance',
      limit: 20,
      offset: 0,
    });
    expect(res.totalCount).toBe(1);
    expect(res.data).toHaveLength(1);
    expect(res.data[0]?.description).toBe('rare maint');
  });

  test('no category filter returns every category', async () => {
    await repo.create(input({ category: 'fuel' }));
    await repo.create(input({ category: 'maintenance' }));
    await repo.create(input({ category: 'misc' }));

    const all = await repo.findPaginated({ userId: USER_A });
    expect(all.totalCount).toBe(3);
  });

  test('category filter composes with search (both applied)', async () => {
    await repo.create(input({ category: 'maintenance', description: 'brake job' }));
    await repo.create(input({ category: 'maintenance', description: 'oil change' }));
    await repo.create(input({ category: 'fuel', description: 'brake cleaner top-up' }));

    const res = await repo.findPaginated({
      userId: USER_A,
      category: 'maintenance',
      search: 'brake',
    });
    expect(res.totalCount).toBe(1);
    expect(res.data[0]?.description).toBe('brake job');
  });

  test('category filter is user-scoped', async () => {
    await repo.create(input({ userId: USER_A, vehicleId: VEHICLE_A, category: 'maintenance' }));
    await repo.create(input({ userId: USER_B, vehicleId: VEHICLE_B, category: 'maintenance' }));

    const a = await repo.findPaginated({ userId: USER_A, category: 'maintenance' });
    expect(a.totalCount).toBe(1);
    expect(a.data.every((e) => e.userId === USER_A)).toBe(true);
  });
});

describe('findAll order', () => {
  test('expenses on the same date come back in a fixed order on every database', async () => {
    for (const id of ['exp-b', 'exp-c', 'exp-a']) await repo.create(input({ id }));
    await repo.create(input({ id: 'exp-later', date: new Date('2026-02-01') }));

    const rows = await repo.findAll({ userId: USER_A });

    expect(rows.map((e) => e.id)).toEqual(['exp-later', 'exp-c', 'exp-b', 'exp-a']);
  });
});
