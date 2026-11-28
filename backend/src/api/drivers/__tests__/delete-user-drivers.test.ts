import { beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { users } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

async function seedUser(id: string): Promise<void> {
  await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
    id,
    `${id}@example.test`,
    id,
  ]);
}

async function seedCar(id: string, ownerId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Kia', 'Rio', 2020)",
    [id, ownerId]
  );
}

async function seedDriver(id: string, vehicleId: string, userId: string): Promise<void> {
  await ctx.sql.run(
    'INSERT INTO vehicle_drivers (id, vehicle_id, user_id, name, created_by) VALUES (?, ?, ?, ?, ?)',
    [id, vehicleId, userId, userId, userId]
  );
}

const deleteUser = (id: string) => appContext().asyncDb.delete(users).where(eq(users.id, id));

const ids = async (table: string) =>
  (await ctx.sql.all<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);

describe('deleting a user who is a driver', () => {
  test('a user who drives their own car is deleted with the car and its driver row', async () => {
    await seedUser('self');
    await seedCar('self-car', 'self');
    await seedDriver('self-driver', 'self-car', 'self');

    await deleteUser('self');

    expect(await ids('users')).toEqual([ctx.user.id]);
    expect(await ids('vehicles')).toEqual([]);
    expect(await ids('vehicle_drivers')).toEqual([]);
  });

  test('the same delete inside a transaction commits', async () => {
    await seedUser('self');
    await seedCar('self-car', 'self');
    await seedDriver('self-driver', 'self-car', 'self');

    await appContext().asyncDb.transaction(async (tx) => {
      await tx.delete(users).where(eq(users.id, 'self'));
    });

    expect(await ids('users')).toEqual([ctx.user.id]);
    expect(await ids('vehicle_drivers')).toEqual([]);
  });

  test('a user who drives a shared car is deleted and the car keeps the driver row', async () => {
    await seedCar('shared-car', ctx.user.id);
    await seedUser('guest');
    await seedDriver('guest-driver', 'shared-car', 'guest');

    await deleteUser('guest');

    expect(await ids('users')).toEqual([ctx.user.id]);
    expect(await ids('vehicles')).toEqual(['shared-car']);
    expect(
      await ctx.sql.all('SELECT id, vehicle_id, user_id, created_by FROM vehicle_drivers')
    ).toEqual([{ id: 'guest-driver', vehicle_id: 'shared-car', user_id: null, created_by: null }]);
  });

  test('a driver row for a missing car is still refused', async () => {
    await expect(seedDriver('orphan', 'no-such-car', ctx.user.id)).rejects.toThrow();
    expect(await ids('vehicle_drivers')).toEqual([]);
  });
});
