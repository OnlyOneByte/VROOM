import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { NotFoundError } from '../../errors';
import { openTestDatabase, type TestDatabase } from '../../test-helpers/test-db';
import {
  requireVehicleAccess,
  requireVehiclesAccess,
  resolveVehicleAccess,
  type VehicleAccessMode,
} from '../vehicle-access';

let testDb: TestDatabase;
let db: AsyncAppDatabase;

const OWNER = 'u-owner';
const INVITEE = 'u-invitee';
const STRANGER = 'u-stranger';
const VEHICLE = 'v-shared';

beforeEach(async () => {
  testDb = await openTestDatabase();

  for (const id of [OWNER, INVITEE, STRANGER]) {
    await testDb.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      id,
      `${id}@test.com`,
      id,
    ]);
  }
  await testDb.sql.run(
    'INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, ?, ?, ?)',
    [VEHICLE, OWNER, 'Honda', 'Civic', 2021]
  );
  db = testDb.asyncDb;
});
afterEach(() => testDb.close());

async function share(status: string, level = 'viewer', sharedWith = INVITEE): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    [`s-${status}-${level}-${sharedWith}`, VEHICLE, OWNER, sharedWith, level, status]
  );
}

describe('resolveVehicleAccess', () => {
  test('the owner resolves to owner without a share row', async () => {
    expect(await resolveVehicleAccess(VEHICLE, OWNER, db)).toMatchObject({
      role: 'owner',
      ownerId: OWNER,
    });
  });

  test('accepted viewer and editor shares resolve to their level, scoped to the owner', async () => {
    await share('accepted', 'viewer');
    await share('accepted', 'editor', STRANGER);
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toMatchObject({
      role: 'viewer',
      ownerId: OWNER,
    });
    expect(await resolveVehicleAccess(VEHICLE, STRANGER, db)).toMatchObject({
      role: 'editor',
      ownerId: OWNER,
    });
  });

  test('pending, declined and revoked shares grant nothing', async () => {
    for (const status of ['pending', 'declined', 'revoked']) {
      await testDb.sql.run('DELETE FROM vehicle_shares');
      await share(status, 'editor');
      expect(await resolveVehicleAccess(VEHICLE, INVITEE, db), status).toBeNull();
    }
  });

  test('a revoked share next to a new accepted one resolves to the accepted level', async () => {
    await share('revoked', 'editor');
    await share('accepted', 'viewer');
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toMatchObject({
      role: 'viewer',
      ownerId: OWNER,
    });
  });

  test('a stranger and a missing vehicle both resolve to null', async () => {
    await share('accepted', 'editor');
    expect(await resolveVehicleAccess(VEHICLE, STRANGER, db)).toBeNull();
    expect(await resolveVehicleAccess('does-not-exist', OWNER, db)).toBeNull();
  });

  test('ownership comes from vehicles.userId, not the share row ownerId', async () => {
    await share('accepted', 'editor', STRANGER);
    await testDb.sql.run('UPDATE vehicle_shares SET owner_id = ? WHERE shared_with_id = ?', [
      STRANGER,
      STRANGER,
    ]);
    expect(await resolveVehicleAccess(VEHICLE, STRANGER, db)).toMatchObject({
      role: 'editor',
      ownerId: OWNER,
    });
  });
});

describe('requireVehicleAccess', () => {
  const cases: [
    string,
    (() => Promise<void>) | null,
    string,
    Record<VehicleAccessMode, boolean>,
  ][] = [
    ['owner', null, OWNER, { read: true, write: true, owner: true }],
    [
      'editor',
      () => share('accepted', 'editor'),
      INVITEE,
      { read: true, write: true, owner: false },
    ],
    [
      'viewer',
      () => share('accepted', 'viewer'),
      INVITEE,
      { read: true, write: false, owner: false },
    ],
    [
      'pending',
      () => share('pending', 'editor'),
      INVITEE,
      { read: false, write: false, owner: false },
    ],
    ['stranger', null, STRANGER, { read: false, write: false, owner: false }],
  ];

  for (const [who, setup, userId, allowed] of cases) {
    for (const mode of ['read', 'write', 'owner'] as const) {
      test(`${who} ${allowed[mode] ? 'passes' : 'gets NotFound on'} ${mode}`, async () => {
        await setup?.();
        const attempt = requireVehicleAccess(VEHICLE, userId, mode, db);
        if (allowed[mode]) {
          expect((await attempt).ownerId).toBe(OWNER);
        } else {
          await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
        }
      });
    }
  }
});

describe('requireVehiclesAccess', () => {
  async function addVehicle(id: string, owner: string): Promise<void> {
    await testDb.sql.run(
      'INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, ?, ?, ?)',
      [id, owner, 'Mazda', '3', 2020]
    );
  }

  test('returns one owner id per distinct owner, ignoring repeated vehicles', async () => {
    await addVehicle('v-own', INVITEE);
    await share('accepted', 'editor');
    const owners = await requireVehiclesAccess([VEHICLE, 'v-own', VEHICLE], INVITEE, 'write', db);
    expect([...owners].sort()).toEqual([OWNER, INVITEE].sort());
  });

  test('an empty list passes with no owners', async () => {
    expect((await requireVehiclesAccess([], STRANGER, 'owner', db)).size).toBe(0);
  });

  test('one inaccessible vehicle fails the whole list', async () => {
    await addVehicle('v-own', INVITEE);
    await expect(
      requireVehiclesAccess(['v-own', VEHICLE], INVITEE, 'read', db)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
