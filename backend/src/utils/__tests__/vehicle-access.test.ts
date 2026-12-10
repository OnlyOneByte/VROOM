import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { NotFoundError } from '../../errors';
import { syncBuiltInRoles } from '../../permissions/grants';
import { openTestDatabase, type TestDatabase } from '../../test-helpers/test-db';
import {
  requireVehicleAccess,
  requireVehicleOwner,
  requireVehiclesOwner,
  resolveVehicleAccess,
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
      `${id}@test.invalid`,
      id,
    ]);
  }
  await testDb.sql.run(
    'INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, ?, ?, ?)',
    [VEHICLE, OWNER, 'Honda', 'Civic', 2021]
  );
  db = testDb.asyncDb;
  await syncBuiltInRoles(db);
});
afterEach(() => testDb.close());

async function share(status: string, level = 'viewer', sharedWith = INVITEE): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    [`s-${status}-${level}-${sharedWith}`, VEHICLE, OWNER, sharedWith, level, status]
  );
  await testDb.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [`ra-${status}-${level}-${sharedWith}`, sharedWith, `builtin_${level}`, VEHICLE]
  );
}

async function denyRead(userId: string): Promise<void> {
  await testDb.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('po-deny-read', ?, 'vehicle', ?, 'vehicle.read', 'deny')",
    [userId, VEHICLE]
  );
}

describe('resolveVehicleAccess', () => {
  test('the owner resolves to owner without a share row', async () => {
    expect(await resolveVehicleAccess(VEHICLE, OWNER, db)).toMatchObject({
      role: 'owner',
      ownerId: OWNER,
    });
  });

  test('accepted viewer, editor and co-owner shares resolve to a member of the owner', async () => {
    await share('accepted', 'viewer');
    await share('accepted', 'editor', STRANGER);
    for (const userId of [INVITEE, STRANGER]) {
      expect(await resolveVehicleAccess(VEHICLE, userId, db)).toMatchObject({
        role: 'member',
        ownerId: OWNER,
      });
    }
    await testDb.sql.run('DELETE FROM vehicle_shares');
    await testDb.sql.run('DELETE FROM role_assignments WHERE scope_id = ?', [VEHICLE]);
    await share('accepted', 'co_owner');
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toMatchObject({
      role: 'member',
      financials: { read: true, write: true },
    });
  });

  test('access follows the permission resolver, not the share row alone', async () => {
    await testDb.sql.run(
      `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, created_at, updated_at)
       VALUES ('s-bare', ?, ?, ?, 'editor', 'accepted', 0, 0)`,
      [VEHICLE, OWNER, INVITEE]
    );
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toBeNull();
    await testDb.sql.run('DELETE FROM vehicle_shares');
    await share('accepted', 'editor');
    await denyRead(INVITEE);
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toBeNull();
  });

  test('a disabled member and a disabled owner resolve to null', async () => {
    await share('accepted', 'editor');
    await testDb.sql.run('UPDATE users SET disabled_at = 1 WHERE id IN (?, ?)', [INVITEE, OWNER]);
    expect(await resolveVehicleAccess(VEHICLE, INVITEE, db)).toBeNull();
    expect(await resolveVehicleAccess(VEHICLE, OWNER, db)).toBeNull();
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
      role: 'member',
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
      role: 'member',
      ownerId: OWNER,
    });
  });
});

describe('requireVehicleAccess and requireVehicleOwner', () => {
  const cases: [string, (() => Promise<void>) | null, string, Record<'read' | 'owner', boolean>][] =
    [
      ['owner', null, OWNER, { read: true, owner: true }],
      ['co-owner', () => share('accepted', 'co_owner'), INVITEE, { read: true, owner: false }],
      ['editor', () => share('accepted', 'editor'), INVITEE, { read: true, owner: false }],
      ['viewer', () => share('accepted', 'viewer'), INVITEE, { read: true, owner: false }],
      ['pending', () => share('pending', 'editor'), INVITEE, { read: false, owner: false }],
      [
        'denied read',
        async () => {
          await share('accepted', 'editor');
          await denyRead(INVITEE);
        },
        INVITEE,
        { read: false, owner: false },
      ],
      ['stranger', null, STRANGER, { read: false, owner: false }],
      [
        'disabled owner',
        () => testDb.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [OWNER]),
        OWNER,
        { read: false, owner: false },
      ],
    ];

  for (const [who, setup, userId, allowed] of cases) {
    test(`${who} ${allowed.read ? 'passes' : 'gets NotFound on'} read`, async () => {
      await setup?.();
      const attempt = requireVehicleAccess(VEHICLE, userId, db);
      if (allowed.read) {
        expect((await attempt).ownerId).toBe(OWNER);
      } else {
        await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
      }
    });
    test(`${who} ${allowed.owner ? 'passes' : 'gets NotFound on'} owner`, async () => {
      await setup?.();
      const attempt = requireVehicleOwner(VEHICLE, userId, db);
      if (allowed.owner) {
        await attempt;
      } else {
        await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
      }
    });
  }
});

describe('requireVehiclesOwner', () => {
  async function addVehicle(id: string, owner: string): Promise<void> {
    await testDb.sql.run(
      'INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, ?, ?, ?)',
      [id, owner, 'Mazda', '3', 2020]
    );
  }

  test('passes when every vehicle is owned, ignoring repeated ones', async () => {
    await addVehicle('v-own', OWNER);
    await requireVehiclesOwner([VEHICLE, 'v-own', VEHICLE], OWNER, db);
  });

  test('an empty list passes', async () => {
    await requireVehiclesOwner([], STRANGER, db);
  });

  test('one vehicle owned by someone else fails the whole list, even with a co-owner share', async () => {
    await addVehicle('v-own', INVITEE);
    await share('accepted', 'co_owner');
    await expect(requireVehiclesOwner(['v-own', VEHICLE], INVITEE, db)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});
