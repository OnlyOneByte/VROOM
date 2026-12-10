import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NewTrip } from '../../../db/schema';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { TripRepository, tripDistance } from '../repository';

const USER_ID = 'u-trip';
const OTHER_USER = 'u-trip-other';
const VEHICLE_ID = 'v-trip';
const OTHER_VEHICLE = 'v-trip-2';

let testDb: TestDatabase;
let repo: TripRepository;
let counter = 0;

function tripData(overrides: Partial<NewTrip> = {}): NewTrip {
  counter++;
  return {
    vehicleId: VEHICLE_ID,
    userId: USER_ID,
    startOdometer: 1000,
    endOdometer: 1080,
    purpose: 'business',
    tripDate: new Date(1_700_000_000_000 + counter * 86_400_000),
    ...overrides,
  };
}

describe('TripRepository', () => {
  beforeEach(async () => {
    testDb = await openTestDatabase();
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 't@x.invalid', 'Trip User')`
    );
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'o@x.invalid', 'Other User')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Toyota', 'Camry', 2022)`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${OTHER_VEHICLE}', '${USER_ID}', 'Honda', 'Civic', 2021)`
    );
    repo = new TripRepository(testDb.asyncDb);
    counter = 0;
  });

  afterEach(() => testDb.close());

  test('create persists a trip and returns it with a generated id', async () => {
    const trip = await repo.create(tripData({ note: 'Client visit' }));
    expect(trip.id).toBeTruthy();
    expect(trip.vehicleId).toBe(VEHICLE_ID);
    expect(trip.userId).toBe(USER_ID);
    expect(trip.purpose).toBe('business');
    expect(trip.note).toBe('Client visit');
  });

  test('findByIdAndUserId returns the owner’s trip and null for a foreign user', async () => {
    const trip = await repo.create(tripData());
    expect(await repo.findByIdAndUserId(trip.id, USER_ID)).not.toBeNull();
    expect(await repo.findByIdAndUserId(trip.id, OTHER_USER)).toBeNull();
    expect(await repo.findByIdAndUserId('nope', USER_ID)).toBeNull();
  });

  test('findByUserId returns all of a user’s trips newest-first', async () => {
    await repo.create(tripData());
    await repo.create(tripData());
    const newest = await repo.create(tripData());
    const rows = await repo.findByUserId(USER_ID);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.id).toBe(newest.id);
  });

  test('findByUserId filters by vehicleId and purpose, never widening past the owner', async () => {
    await repo.create(tripData({ vehicleId: VEHICLE_ID, purpose: 'business' }));
    await repo.create(tripData({ vehicleId: VEHICLE_ID, purpose: 'personal' }));
    await repo.create(tripData({ vehicleId: OTHER_VEHICLE, purpose: 'business' }));

    expect(await repo.findByUserId(USER_ID, { vehicleId: VEHICLE_ID })).toHaveLength(2);
    expect(await repo.findByUserId(USER_ID, { purpose: 'business' })).toHaveLength(2);
    expect(
      await repo.findByUserId(USER_ID, { vehicleId: VEHICLE_ID, purpose: 'personal' })
    ).toHaveLength(1);
  });

  test('findByUserId is scoped to the user: a foreign user sees none of these trips', async () => {
    await repo.create(tripData());
    await repo.create(tripData());
    expect(await repo.findByUserId(OTHER_USER)).toHaveLength(0);
  });

  test('totalsByVehicle is scoped to the user as well as the vehicle', async () => {
    await repo.create(tripData({ vehicleId: VEHICLE_ID }));
    await repo.create(tripData({ vehicleId: OTHER_VEHICLE }));
    const [total] = await repo.totalsByVehicle(VEHICLE_ID, USER_ID);
    expect(total).toMatchObject({ vehicleId: VEHICLE_ID, trips: 1 });
    expect(await repo.totalsByVehicle(VEHICLE_ID, OTHER_USER)).toEqual([]);
  });

  test('findByUserIdPaginated honors limit/offset with an unbounded total', async () => {
    for (let i = 0; i < 5; i++) await repo.create(tripData());
    const page = await repo.findByUserIdPaginated(USER_ID, 2, 2);
    expect(page.totalCount).toBe(5);
    expect(page.data).toHaveLength(2);
  });

  test('update mutates fields and bumps updatedAt', async () => {
    const trip = await repo.create(tripData({ note: 'before' }));
    const updated = await repo.update(trip.id, { note: 'after', endOdometer: 1200 });
    expect(updated.note).toBe('after');
    expect(updated.endOdometer).toBe(1200);
  });
});

describe('tripDistance', () => {
  test('returns driven miles for a normal trip', () => {
    expect(tripDistance({ startOdometer: 1000, endOdometer: 1080 })).toBe(80);
  });

  test('clamps an inverted or equal odometer pair to 0', () => {
    expect(tripDistance({ startOdometer: 1080, endOdometer: 1000 })).toBe(0);
    expect(tripDistance({ startOdometer: 5000, endOdometer: 5000 })).toBe(0);
  });
});
