import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { OdometerRepository } from '../repository';

const USER_ID = 'u-cft';
const OTHER_USER = 'u-cft-2';
const VEHICLE_ID = 'v-cft';

let testDb: TestDatabase;
let repo: OdometerRepository;

async function countEntries(vehicleId = VEHICLE_ID): Promise<number> {
  return (
    (await testDb.sql.get('SELECT COUNT(*) AS n FROM odometer_entries WHERE vehicle_id = ?', [
      vehicleId,
    ])) as {
      n: number;
    }
  ).n;
}

describe('OdometerRepository.createFromTrip', () => {
  beforeEach(async () => {
    testDb = await openTestDatabase();
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'c@x.invalid', 'C')`
    );
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'o@x.invalid', 'O')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${VEHICLE_ID}', '${USER_ID}', 'Toyota', 'Camry', 2022)`
    );
    repo = new OdometerRepository(testDb.asyncDb);
  });

  afterEach(() => testDb.close());

  const base = (over: Partial<{ odometer: number; recordedAt: Date }> = {}) => ({
    tripId: 't-1',
    vehicleId: VEHICLE_ID,
    userId: USER_ID,
    odometer: 5000,
    recordedAt: new Date('2024-06-20T12:00'),
    ...over,
  });

  test('creates an odometer entry from a trip reading (feeds getCurrentOdometer)', async () => {
    const created = await repo.createFromTrip(base());
    expect(created).not.toBeNull();
    expect(created?.odometer).toBe(5000);
    expect(await countEntries()).toBe(1);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(5000);
  });

  test('defaults a provenance note when none supplied', async () => {
    const created = await repo.createFromTrip(base());
    expect(created?.note).toBe('From trip');
  });

  test('DEDUPS a same (vehicle, day, reading) entry → returns null, no second row', async () => {
    await repo.createFromTrip(base());
    const dup = await repo.createFromTrip(base({ recordedAt: new Date('2024-06-20T20:30') }));
    expect(dup).toBeNull();
    expect(await countEntries()).toBe(1);
  });

  test('a DIFFERENT reading on the same day DOES insert (not a dup)', async () => {
    await repo.createFromTrip(base({ odometer: 5000 }));
    const second = await repo.createFromTrip(base({ odometer: 5200 }));
    expect(second).not.toBeNull();
    expect(await countEntries()).toBe(2);
    expect(await repo.getCurrentOdometer(VEHICLE_ID, USER_ID)).toBe(5200);
  });

  test('the SAME reading on a DIFFERENT day DOES insert (distinct observation)', async () => {
    await repo.createFromTrip(base({ recordedAt: new Date('2024-06-20T12:00') }));
    const nextDay = await repo.createFromTrip(base({ recordedAt: new Date('2024-06-21T12:00') }));
    expect(nextDay).not.toBeNull();
    expect(await countEntries()).toBe(2);
  });

  test('dedup is userId-scoped — a foreign user’s same-day-same-reading row does NOT block this insert', async () => {
    await testDb.sql.run(
      `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
       VALUES ('odo-foreign', '${VEHICLE_ID}', '${OTHER_USER}', 5000, ${Math.floor(new Date(2024, 5, 20, 12).getTime() / 1000)})`
    );
    const created = await repo.createFromTrip(base());
    expect(created, 'our insert is not blocked by a foreign user row').not.toBeNull();
  });

  test('dedups against a manually logged entry with the same day and reading', async () => {
    await repo.create({
      vehicleId: VEHICLE_ID,
      userId: USER_ID,
      odometer: 5000,
      recordedAt: new Date('2024-06-20T09:00'),
      note: null,
    });
    const fromTrip = await repo.createFromTrip(base({ recordedAt: new Date('2024-06-20T18:00') }));
    expect(fromTrip, 'a trip reading matching a manual entry dedups').toBeNull();
    expect(await countEntries()).toBe(1);
  });

  test('the dedup window is the local calendar day, not a UTC slice', async () => {
    const first = new Date('2024-06-20T12:00');
    await repo.createFromTrip(base({ recordedAt: first }));
    const sameLocalDay = new Date(first.getFullYear(), first.getMonth(), first.getDate(), 23, 0, 0);
    const dup = await repo.createFromTrip(base({ recordedAt: sameLocalDay }));
    expect(dup, 'same local day + same reading dedups').toBeNull();
    const nextLocalDay = new Date(
      first.getFullYear(),
      first.getMonth(),
      first.getDate() + 1,
      1,
      0,
      0
    );
    const next = await repo.createFromTrip(base({ recordedAt: nextLocalDay }));
    expect(next, 'next local day inserts').not.toBeNull();
    expect(await countEntries()).toBe(2);
  });

  test('with a client time zone, the dedup window is the user’s calendar day, whatever the server zone', async () => {
    const timeZone = 'America/Los_Angeles';
    await repo.createFromTrip({
      ...base({ recordedAt: new Date('2024-06-20T08:00:00Z') }),
      timeZone,
    });
    const sameUserDay = await repo.createFromTrip({
      ...base({ recordedAt: new Date('2024-06-21T03:00:00Z') }),
      timeZone,
    });
    expect(sameUserDay, '01:00 and 20:00 on 20 June in Los Angeles dedup').toBeNull();
    const previousUserDay = await repo.createFromTrip({
      ...base({ recordedAt: new Date('2024-06-20T06:00:00Z') }),
      timeZone,
    });
    expect(previousUserDay, '23:00 on 19 June in Los Angeles is another day').not.toBeNull();
    expect(await countEntries()).toBe(2);
  });

  test('deleteLinkedTripEntry removes the trip entry on the user’s calendar day', async () => {
    const timeZone = 'America/Los_Angeles';
    await repo.createFromTrip({
      ...base({ recordedAt: new Date('2024-06-21T03:00:00Z') }),
      timeZone,
    });
    const removed = await repo.deleteLinkedTripEntry({
      ...base({ recordedAt: new Date('2024-06-20T08:00:00Z') }),
      timeZone,
    });
    expect(removed).toHaveLength(1);
    expect(await countEntries()).toBe(0);
  });
});
