import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NewExpense } from '../../../db/schema';
import { expenses } from '../../../db/schema';
import { ConflictError } from '../../../errors';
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

function expenseInput(overrides: Partial<NewExpense>): NewExpense {
  return {
    vehicleId: VEHICLE_A,
    userId: USER_A,
    category: 'fuel',
    date: new Date('2026-01-15'),
    expenseAmount: 4250,
    ...overrides,
  } as NewExpense;
}

async function countRows(): Promise<number> {
  return (await testDb.asyncDb.select().from(expenses)).length;
}

describe('createIdempotent', () => {
  test('same (userId, clientId) twice creates exactly one row', async () => {
    const input = expenseInput({ clientId: 'client-key-1' });

    const first = await repo.createIdempotent(input);
    const second = await repo.createIdempotent(input);

    expect(second.id).toBe(first.id);
    expect(await countRows()).toBe(1);
  });

  test('second call returns the original row, not a mutated copy', async () => {
    const first = await repo.createIdempotent(
      expenseInput({ clientId: 'client-key-2', expenseAmount: 10 })
    );
    const second = await repo.createIdempotent(
      expenseInput({ clientId: 'client-key-2', expenseAmount: 999 })
    );

    expect(second.id).toBe(first.id);
    expect(second.expenseAmount).toBe(10);
    expect(await countRows()).toBe(1);
  });

  test('same clientId across different users yields two distinct rows', async () => {
    const a = await repo.createIdempotent(
      expenseInput({ userId: USER_A, vehicleId: VEHICLE_A, clientId: 'shared-key' })
    );
    const b = await repo.createIdempotent(
      expenseInput({ userId: USER_B, vehicleId: VEHICLE_B, clientId: 'shared-key' })
    );

    expect(b.id).not.toBe(a.id);
    expect(await countRows()).toBe(2);
  });

  test('no clientId falls back to plain create (no dedup)', async () => {
    await repo.createIdempotent(expenseInput({}));
    await repo.createIdempotent(expenseInput({}));

    expect(await countRows()).toBe(2);
  });

  test('findByClientId is user-scoped', async () => {
    await repo.createIdempotent(
      expenseInput({ userId: USER_A, vehicleId: VEHICLE_A, clientId: 'scoped-key' })
    );

    expect(await repo.findByClientId('scoped-key', USER_A)).not.toBeNull();
    expect(await repo.findByClientId('scoped-key', USER_B)).toBeNull();
  });
});

describe('createIdempotent replay scoping', () => {
  test('a clientId already saved on another of the same user vehicles is a conflict, not that row', async () => {
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-a2', '${USER_A}', 'Mazda', 'CX-5', 2023)`
    );
    await repo.createIdempotent(expenseInput({ clientId: 'scope-1' }));

    await expect(
      repo.createIdempotent(expenseInput({ clientId: 'scope-1', vehicleId: 'veh-a2' }))
    ).rejects.toThrow(ConflictError);
    expect(await repo.findReplay('scope-1', USER_A, VEHICLE_A)).not.toBeNull();
    await expect(repo.findReplay('scope-1', USER_A, 'veh-a2')).rejects.toThrow(ConflictError);
    expect(await countRows()).toBe(1);
  });
});

describe('concurrent writes check the odometer against each other', () => {
  test('of two readings that conflict, sent at once, the second is refused', async () => {
    const check = (mileage: number, date: Date) => ({
      vehicleId: VEHICLE_A,
      mileage,
      date,
      timeZone: 'UTC',
    });
    const earlier = new Date('2026-01-10T12:00:00Z');
    const later = new Date('2026-01-20T12:00:00Z');
    const results = await Promise.allSettled([
      repo.createIdempotent(expenseInput({ date: earlier, mileage: 5000 }), check(5000, earlier)),
      repo.createIdempotent(expenseInput({ date: later, mileage: 4000 }), check(4000, later)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await countRows()).toBe(1);
  });
});
