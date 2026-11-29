// createTestApp() must run before any DB-bound import: import only the harness and bun:test.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function indexActiveStatuses(): Promise<string[]> {
  const row = await ctx.sql.get<{ sql: string }>(
    ON_POSTGRES
      ? 'SELECT indexdef AS sql FROM pg_indexes WHERE indexname = ?'
      : "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    ['vehicle_shares_active_idx']
  );
  expect(row?.sql).toBeString();

  const where = (
    ON_POSTGRES ? /status = ANY \(ARRAY\[([^\]]*)\]/i : /where\s+status\s+in\s*\(([^)]*)\)/i
  ).exec(row?.sql ?? '');
  expect(where).not.toBeNull();
  return (where?.[1] ?? '')
    .split(',')
    .map((literal) =>
      literal
        .trim()
        .replace(/::text$/, '')
        .replace(/^'|'$/g, '')
    )
    .sort();
}

async function seedShare(
  id: string,
  status: string,
  vehicleId: string,
  sharedWithId: string
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, created_at)
     VALUES (?, ?, ?, ?, 'viewer', ?, 1700000000)`,
    [id, vehicleId, ctx.user.id, sharedWithId, status]
  );
}

async function seedVehicle(id: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year, created_at, updated_at)
     VALUES (?, ?, 'Honda', 'Civic', 2020, 1700000000, 1700000000)`,
    [id, ctx.user.id]
  );
}

async function seedInvitee(id: string): Promise<void> {
  await ctx.sql.run(`INSERT INTO users (id, email, display_name) VALUES (?, ?, 'Invitee')`, [
    id,
    `${id}@example.com`,
  ]);
}

describe('active-share status pairing', () => {
  test('the partial unique index lists exactly ACTIVE_SHARE_STATUSES', async () => {
    const { ACTIVE_SHARE_STATUSES } = await import('../repository');

    expect(await indexActiveStatuses()).toEqual([...ACTIVE_SHARE_STATUSES].sort());
  });

  test('isActiveShareStatus accepts every listed status and nothing else', async () => {
    const { ACTIVE_SHARE_STATUSES, isActiveShareStatus } = await import('../repository');

    for (const status of ACTIVE_SHARE_STATUSES) {
      expect(isActiveShareStatus(status)).toBe(true);
    }
    for (const status of ['declined', 'revoked', '', 'Pending']) {
      expect(isActiveShareStatus(status)).toBe(false);
    }
  });

  test('the dup-invite gate admits exactly the statuses the index reserves a slot for', async () => {
    const slotHolders = await indexActiveStatuses();

    await seedVehicle('veh-1');
    for (const status of ['pending', 'accepted', 'declined', 'revoked']) {
      const invitee = `invitee-${status}`;
      await seedInvitee(invitee);
      await seedShare(`share-${status}`, status, 'veh-1', invitee);

      const found = await repos().vehicleShares.findActiveInvite(
        'veh-1',
        `${invitee}@example.com`,
        invitee
      );
      expect(found !== null).toBe(slotHolders.includes(status));
    }
  });

  test('"shared with me" surfaces exactly the active statuses', async () => {
    await seedInvitee('invitee-multi');
    for (const status of ['pending', 'accepted', 'declined', 'revoked']) {
      await seedVehicle(`veh-${status}`);
      await seedShare(`recv-${status}`, status, `veh-${status}`, 'invitee-multi');
    }

    const received = await repos().vehicleShares.findReceivedByUser('invitee-multi');
    expect(received.map((s) => s.status).sort()).toEqual(['accepted', 'pending']);
  });
});

describe('share lists with the same created time', () => {
  test('come back in id order, for the owner and for the invitee', async () => {
    await seedInvitee('invitee-tie');
    for (const id of ['share-c', 'share-b', 'share-a']) {
      await seedVehicle(`veh-${id}`);
      await seedShare(id, 'pending', `veh-${id}`, 'invitee-tie');
    }

    const owned = await repos().vehicleShares.findByOwner(ctx.user.id);
    expect(owned.map((s) => s.id)).toEqual(['share-a', 'share-b', 'share-c']);
    const received = await repos().vehicleShares.findReceivedByUser('invitee-tie');
    expect(received.map((s) => s.id)).toEqual(['share-a', 'share-b', 'share-c']);
  });
});
