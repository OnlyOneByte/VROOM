import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { OdometerRepository } from '../repository';

const USER_ID = 'u-cur';
const VEHICLE_ID = 'v-cur';
const OTHER_VEHICLE_ID = 'v-other';

let testDb: TestDatabase;
let repo: OdometerRepository;
let expenseCounter = 0;
let odometerCounter = 0;

async function insertExpenseWithMileage(mileage: number, vehicleId = VEHICLE_ID): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, mileage)
     VALUES ('exp-cur-${++expenseCounter}', '${vehicleId}', '${USER_ID}', 'fuel', 1700000000, 50.0, ${mileage})`
  );
}

async function insertExpenseWithoutMileage(vehicleId = VEHICLE_ID): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount)
     VALUES ('exp-cur-${++expenseCounter}', '${vehicleId}', '${USER_ID}', 'maintenance', 1700000000, 100.0)`
  );
}

async function insertOdometerEntry(odometer: number, vehicleId = VEHICLE_ID): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
     VALUES ('odo-cur-${++odometerCounter}', '${vehicleId}', '${USER_ID}', ${odometer}, 1700000000)`
  );
}

describe('OdometerRepository.getCurrentOdometer', () => {
  beforeEach(async () => {
    testDb = await openTestDatabase();
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'cur@test.invalid', 'Cur User')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Honda', 'Civic', 2023)`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${OTHER_VEHICLE_ID}', '${USER_ID}', 'Toyota', 'Corolla', 2021)`
    );
    repo = new OdometerRepository(testDb.asyncDb);
    expenseCounter = 0;
    odometerCounter = 0;
  });

  afterEach(() => {
    testDb.close();
  });

  test('returns null when the vehicle has no readings on either source', async () => {
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBeNull();
  });

  test('returns the max expense mileage when only expenses have readings', async () => {
    await insertExpenseWithMileage(12000);
    await insertExpenseWithMileage(15000);
    await insertExpenseWithMileage(9000);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(15000);
  });

  test('returns the max manual entry when only manual entries exist', async () => {
    await insertOdometerEntry(30000);
    await insertOdometerEntry(42000);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(42000);
  });

  test('takes the max ACROSS both sources by value, not by recency', async () => {
    await insertExpenseWithMileage(20000);
    await insertOdometerEntry(55000);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(55000);
  });

  test('max can come from the expense source when it is higher', async () => {
    await insertExpenseWithMileage(88000);
    await insertOdometerEntry(40000);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(88000);
  });

  test('ignores expenses with NULL mileage (non-fuel / no reading)', async () => {
    await insertExpenseWithoutMileage();
    await insertExpenseWithMileage(7000);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(7000);
  });

  test('is scoped per vehicle — other vehicles never leak in', async () => {
    await insertExpenseWithMileage(10000, VEHICLE_ID);
    await insertOdometerEntry(11000, VEHICLE_ID);
    await insertExpenseWithMileage(999999, OTHER_VEHICLE_ID);
    await insertOdometerEntry(888888, OTHER_VEHICLE_ID);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(11000);
  });

  test('handles a zero reading distinctly from no reading', async () => {
    await insertOdometerEntry(0);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(0);
  });

  test('is userId-scoped — a reading owned by another user never leaks', async () => {
    const OTHER_USER = 'u-other-tenant';
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'other@test.invalid', 'Other')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v-other-tenant', '${OTHER_USER}', 'Mazda', '3', 2020)`
    );
    await testDb.sql.run(
      `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
       VALUES ('odo-other', 'v-other-tenant', '${OTHER_USER}', 77000, 1700000000)`
    );

    expect(await repo.getCurrentOdometer('v-other-tenant', USER_ID)).toBeNull();
    expect(await repo.getCurrentOdometer('v-other-tenant', OTHER_USER)).toBe(77000);
  });

  test("history and current reading never include another user's rows on the same vehicle", async () => {
    const OTHER_USER = 'u-same-car';
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'same@test.invalid', 'Same')`
    );
    await insertExpenseWithMileage(10000);
    await insertOdometerEntry(11000);
    await testDb.sql.run(
      `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, mileage)
       VALUES ('exp-same-car', '${VEHICLE_ID}', '${OTHER_USER}', 'fuel', 1700000100, 20.0, 99000)`
    );
    await testDb.sql.run(
      `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
       VALUES ('odo-same-car', '${VEHICLE_ID}', '${OTHER_USER}', 98000, 1700000100)`
    );

    const mine = await repo.getHistory(VEHICLE_ID, USER_ID);
    expect(mine.data.map((e) => e.odometer).sort()).toEqual([10000, 11000]);
    expect(mine.totalCount).toBe(2);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(11000);

    const theirs = await repo.getHistory(VEHICLE_ID, OTHER_USER);
    expect(theirs.data.map((e) => e.sourceId).sort()).toEqual(['exp-same-car', 'odo-same-car']);
    expect(theirs.totalCount).toBe(2);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, OTHER_USER)).toBe(99000);
  });
});
