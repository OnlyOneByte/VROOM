import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { OdometerRepository } from '../repository';

const USER_ID = 'u-page';
const VEHICLE_ID = 'v-page';

let testDb: TestDatabase;
let repo: OdometerRepository;
let counter = 0;

async function insertEntry(
  odometer: number,
  vehicleId = VEHICLE_ID,
  userId = USER_ID
): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
     VALUES ('odo-page-${++counter}', '${vehicleId}', '${userId}', ${odometer}, ${1700000000 + counter})`
  );
}

describe('OdometerRepository.findByVehicleIdPaginated', () => {
  beforeEach(async () => {
    testDb = await openTestDatabase();
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'page@test.invalid', 'Page User')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Honda', 'Civic', 2023)`
    );
    repo = new OdometerRepository(testDb.asyncDb);
    counter = 0;
  });

  afterEach(() => testDb.close());

  test('returns the vehicle entries newest-first with an accurate totalCount', async () => {
    await insertEntry(10000);
    await insertEntry(20000);
    await insertEntry(30000);
    const { data, totalCount } = await repo.findByVehicleIdPaginated(VEHICLE_ID, USER_ID, 50, 0);
    expect(totalCount).toBe(3);
    expect(data.map((d) => d.odometer)).toEqual([30000, 20000, 10000]);
  });

  test('honors limit + offset against the same total', async () => {
    for (let i = 1; i <= 5; i++) await insertEntry(i * 1000);
    const page = await repo.findByVehicleIdPaginated(VEHICLE_ID, USER_ID, 2, 2);
    expect(page.totalCount).toBe(5);
    expect(page.data).toHaveLength(2);
  });

  test('is userId-scoped — another user’s same-vehicleId rows never leak into data or count', async () => {
    const OTHER_USER = 'u-page-other';
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'po@test.invalid', 'Other')`
    );
    await insertEntry(11000, VEHICLE_ID, USER_ID);
    await insertEntry(99999, VEHICLE_ID, OTHER_USER);

    const { data, totalCount } = await repo.findByVehicleIdPaginated(VEHICLE_ID, USER_ID, 50, 0);
    expect(totalCount).toBe(1);
    expect(data).toHaveLength(1);
    expect(data[0]?.odometer).toBe(11000);
    expect(data.some((d) => d.odometer === 99999)).toBe(false);
  });
});
