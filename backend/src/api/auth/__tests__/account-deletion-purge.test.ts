import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { users, vehicleShares, vehicles } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { FULL_ADMIN_PERMISSIONS } from '../../../permissions/server-admins';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { jobStatuses, resetJobStatusesForTest } from '../../../utils/job-status';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { processBatch } from '../../providers/sync-worker';
import { cancelDeletion } from '../deletion';
import { PURGE_BATCH_SIZE, purgeAccount, purgeDueDeletions } from '../deletion-purge';
import { DEMO_USER_ID } from '../demo-account';
import { storedSessionId } from '../session-id';
import { purgeExpiredSessions } from '../session-purge';
import { confirmSignIn } from '../sign-in-confirm';

const MISSING_FOR_FULL = 'server.audit.read';
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const OWN_CAR = 'purge-own-car';
const BYTES = 'handed-over-photo-bytes';

let ctx: TestApp;
let requestedSecond: number;

const dueSecond = () => requestedSecond + WEEK_SECONDS;
const atSecond = (second: number) => new Date(second * 1000);

beforeEach(async () => {
  ctx = await createTestApp();
  requestedSecond = Math.floor(Date.now() / 1000);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  ctx.close();
});

async function markDue(id: string, due = dueSecond()): Promise<void> {
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [due - WEEK_SECONDS, due, id]
  );
}

async function stillThere(id: string): Promise<boolean> {
  return (await ctx.sql.get('SELECT id FROM users WHERE id = ?', [id])) !== null;
}

async function ownedCounts(id: string): Promise<Record<string, number>> {
  const row = await ctx.sql.get<Record<string, number | string>>(
    `SELECT
      (SELECT COUNT(*) FROM vehicles WHERE user_id = ?) AS vehicles,
      (SELECT COUNT(*) FROM expenses WHERE user_id = ?) AS expenses,
      (SELECT COUNT(*) FROM vehicle_shares WHERE owner_id = ?) AS shares,
      (SELECT COUNT(*) FROM sessions WHERE user_id = ?) AS sessions,
      (SELECT COUNT(*) FROM role_assignments WHERE user_id = ?) AS grants`,
    [id, id, id, id, id]
  );
  return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, Number(v)]));
}

interface DeletedAudit {
  action: string;
  actor: string | null;
  kind: string;
}

async function deletedAudits(id: string): Promise<DeletedAudit[]> {
  return ctx.sql.all<DeletedAudit>(
    "SELECT action, actor_user_id AS actor, actor_kind AS kind FROM audit_events WHERE target_type = 'user' AND target_id = ? AND action = 'account.deleted'",
    [id]
  );
}

async function seedOwnExpense(vehicleId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES (?, ?, ?, 'fuel', 1767225600, 4200)",
    [`purge-expense-${vehicleId}`, vehicleId, ctx.user.id]
  );
}

describe('the deadline', () => {
  test('an account is not purged a second before its deadline and is purged at it', async () => {
    await seedCar(ctx, OWN_CAR);
    await markDue(ctx.user.id);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond() - 1))).toBe('not_due');
    expect((await purgeDueDeletions(atSecond(dueSecond() - 1))).purged).toBe(0);
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect((await ownedCounts(ctx.user.id)).vehicles).toBe(1);

    expect((await purgeDueDeletions(atSecond(dueSecond()))).purged).toBe(1);
    expect(await stillThere(ctx.user.id)).toBe(false);
    expect(await ctx.sql.all('SELECT id FROM vehicles WHERE id = ?', [OWN_CAR])).toEqual([]);
  });

  test('an account with nothing scheduled is never purged', async () => {
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond() + WEEK_SECONDS))).toBe('not_due');
    expect(await stillThere(ctx.user.id)).toBe(true);
  });
});

describe('a request cancelled before the purge', () => {
  async function linkedSignIn(): Promise<string> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, provider_account_id, display_name, credentials) VALUES ('purge-link', ?, 'auth', 'github', 'purge-gh', 'github', '')",
      [ctx.user.id]
    );
    const session = await appContext().lucia.createSession(ctx.user.id, {});
    return storedSessionId(session.id);
  }

  test('a cancel keeps the account and writes no deletion audit', async () => {
    await markDue(ctx.user.id);
    const session = await appContext().lucia.createSession(ctx.user.id, {});
    expect(await cancelDeletion({ id: ctx.user.id, sessionId: storedSessionId(session.id) })).toBe(
      true
    );
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond() + 60))).toBe('not_due');
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });

  test('a sign-in before the deadline keeps the account and its session', async () => {
    const stored = await linkedSignIn();
    await markDue(ctx.user.id);
    expect(await confirmSignIn(ctx.user.id, 'github', 'purge-gh', stored)).toBe(true);
    expect((await purgeDueDeletions(atSecond(dueSecond() + 60))).purged).toBe(0);
    expect(await ctx.sql.all('SELECT id FROM sessions WHERE id = ?', [stored])).toEqual([
      { id: stored },
    ]);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });

  test('a sign-in after the purge confirms no session', async () => {
    const stored = await linkedSignIn();
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await confirmSignIn(ctx.user.id, 'github', 'purge-gh', stored)).toBe(false);
    expect(await ctx.sql.all('SELECT id FROM sessions WHERE user_id = ?', [ctx.user.id])).toEqual(
      []
    );
  });
});

describe('shared cars at the deadline', () => {
  test('a car still shared keeps the request blocked and deletes nothing', async () => {
    const member = await createInvitee(ctx, 'purge-member');
    await seedCar(ctx, OWN_CAR);
    await seedOwnExpense(OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    await markDue(ctx.user.id);
    const before = await ownedCounts(ctx.user.id);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await ownedCounts(ctx.user.id)).toEqual(before);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });

  test('an open invite blocks it too', async () => {
    await seedCar(ctx, OWN_CAR);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email, expires_at) VALUES ('purge-invite', ?, ?, 'viewer', 'pending', 'friend@example.com', ?)",
      [OWN_CAR, ctx.user.id, dueSecond() + 60]
    );
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');
    expect(await stillThere(ctx.user.id)).toBe(true);
  });

  for (const [kind, status, expiresIn] of [
    ['an expired invite', 'pending', -60],
    ['a declined share', 'declined', null],
    ['a revoked share', 'revoked', null],
  ] as const) {
    test(`${kind} still on the car blocks it and deletes nothing`, async () => {
      const member = await createInvitee(ctx, 'purge-member');
      await seedCar(ctx, OWN_CAR);
      await seedOwnExpense(OWN_CAR);
      await ctx.sql.run(
        "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, expires_at) VALUES ('purge-share-row', ?, ?, ?, 'viewer', ?, ?)",
        [
          OWN_CAR,
          ctx.user.id,
          member.id,
          status,
          expiresIn === null ? null : dueSecond() + expiresIn,
        ]
      );
      await markDue(ctx.user.id);
      const before = await ownedCounts(ctx.user.id);

      expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');
      expect(await ownedCounts(ctx.user.id)).toEqual(before);
      expect(await deletedAudits(ctx.user.id)).toEqual([]);
    });
  }

  test('an open transfer of the car blocks it and deletes nothing', async () => {
    const member = await createInvitee(ctx, 'purge-member');
    await seedCar(ctx, OWN_CAR);
    await ctx.sql.run(
      "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at) VALUES ('purge-transfer', ?, 'Camry', ?, ?, 'pending', ?)",
      [OWN_CAR, ctx.user.id, member.id, dueSecond() + 86_400]
    );
    await markDue(ctx.user.id);
    const before = await ownedCounts(ctx.user.id);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');
    expect(await ownedCounts(ctx.user.id)).toEqual(before);
    await ctx.sql.run(
      "UPDATE vehicle_transfers SET status = 'declined' WHERE id = 'purge-transfer'"
    );
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [OWN_CAR])).toBeNull();
  });

  test('a car handed over through an accepted transfer lets the purge go ahead', async () => {
    const member = await createInvitee(ctx, 'purge-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: OWN_CAR,
      toUserId: member.id,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');

    const accepted = await member.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await ctx.sql.get('SELECT user_id FROM vehicles WHERE id = ?', [OWN_CAR])).toEqual({
      user_id: member.id,
    });
  });

  test('a shared car deleted instead lets the purge go ahead', async () => {
    const member = await createInvitee(ctx, 'purge-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('shared');
    const removed = await ctx.authed('DELETE', `/api/v1/vehicles/${OWN_CAR}`);
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
  });
});

describe('the last full admin at the deadline', () => {
  const AUTHORED = 'purge-authored-admin-role';

  async function adminRoleAuthoredByLeaver(holder: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name, built_in, owner_user_id) VALUES (?, 'server', 'Deputy', FALSE, ?)",
      [AUTHORED, ctx.user.id]
    );
    for (const permission of FULL_ADMIN_PERMISSIONS) {
      await ctx.sql.run('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)', [
        AUTHORED,
        permission,
      ]);
    }
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('purge-deputy', ?, ?, NULL)",
      [holder, AUTHORED]
    );
  }

  beforeEach(async () => {
    await ctx.sql.run(
      "DELETE FROM role_assignments WHERE scope_id IS NULL AND role_id = 'builtin_admin'"
    );
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  });

  test('stays blocked while no other full admin would remain', async () => {
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('last_admin');
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect((await ownedCounts(ctx.user.id)).grants).toBeGreaterThan(0);
  });

  async function partialRoleManager(userId: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name, built_in) VALUES ('purge-partial', 'server', 'Steward', FALSE)"
    );
    for (const permission of FULL_ADMIN_PERMISSIONS.filter((p) => p !== MISSING_FOR_FULL)) {
      await ctx.sql.run('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)', [
        'purge-partial',
        permission,
      ]);
    }
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('purge-steward', ?, 'purge-partial', NULL)",
      [userId]
    );
  }

  test('a role manager who is not a full admin does not count', async () => {
    const steward = await createInvitee(ctx, 'purge-steward');
    await partialRoleManager(steward.id);
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('last_admin');
    expect(await stillThere(ctx.user.id)).toBe(true);
  });

  test('a leaver disabled during the grace period still holds the only full-admin grant', async () => {
    const steward = await createInvitee(ctx, 'purge-steward');
    await partialRoleManager(steward.id);
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [
      requestedSecond,
      ctx.user.id,
    ]);
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('last_admin');
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect((await ownedCounts(ctx.user.id)).grants).toBeGreaterThan(0);
  });

  test('another admin who is also leaving does not count', async () => {
    const other = await createInvitee(ctx, 'purge-other-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await markDue(other.id);
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('last_admin');
    expect(await stillThere(ctx.user.id)).toBe(true);
  });

  test('an admin through a role the leaver authored counts, and keeps that role', async () => {
    const deputy = await createInvitee(ctx, 'purge-deputy');
    await adminRoleAuthoredByLeaver(deputy.id);
    await markDue(ctx.user.id);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(
      await ctx.sql.all('SELECT id, owner_user_id AS owner FROM roles WHERE id = ?', [AUTHORED])
    ).toEqual([{ id: AUTHORED, owner: null }]);
    const kept = await ctx.sql.get<{ n: number | string }>(
      'SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?',
      [AUTHORED]
    );
    expect(Number(kept?.n)).toBe(FULL_ADMIN_PERMISSIONS.length);
    expect(
      await ctx.sql.all('SELECT user_id FROM role_assignments WHERE id = ?', ['purge-deputy'])
    ).toEqual([{ user_id: deputy.id }]);
    const res = await deputy.request('GET', '/api/v1/admin/users');
    expect(res.status).toBe(200);
  });

  test('a role the leaver authored that nobody else holds goes with the account', async () => {
    const other = await createInvitee(ctx, 'purge-other-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name, built_in, owner_user_id) VALUES ('purge-own-role', 'vehicle', 'Helper', FALSE, ?)",
      [ctx.user.id]
    );
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await ctx.sql.all("SELECT id FROM roles WHERE id = 'purge-own-role'")).toEqual([]);
  });
});

describe('photos a hand-over recipient still reads from the leaving storage', () => {
  const buckets = new Map<string, FakeStorageProvider>();
  let createInstance: { mockRestore: () => void };
  let member: Invitee;
  let mine: string;
  let theirs: string;

  async function connectStorage(userId: string, providerId: string): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 's3', 'Bucket', '', ?, 'active')",
      [
        providerId,
        userId,
        JSON.stringify({
          endpoint: 'https://s3.example.com',
          bucket: 'b',
          providerRootPath: 'VROOM',
        }),
      ]
    );
    const storage = JSON.stringify({
      defaults: { vehicle_photos: providerId },
      providerCategories: {
        [providerId]: { vehicle_photos: { enabled: true, folderPath: 'Cars' } },
      },
    });
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
      [userId, storage]
    );
  }

  async function storedPhoto(): Promise<void> {
    const provider = await getStorageProviderRegistry().getProvider(mine, ctx.user.id);
    const stored = await provider.upload({
      buffer: Buffer.from(BYTES),
      fileName: 'ph-purge.jpg',
      mimeType: 'image/jpeg',
      entityType: 'vehicle',
      entityId: OWN_CAR,
      pathHint: 'VROOM/Cars',
    });
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('ph-purge', ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 23)",
      [ctx.user.id, OWN_CAR]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('ref-ph-purge', 'ph-purge', ?, ?, 'active')",
      [mine, stored.externalId]
    );
  }

  const thumbnail = () =>
    member.request('GET', `/api/v1/photos/vehicle/${OWN_CAR}/ph-purge/thumbnail`);

  beforeEach(async () => {
    buckets.clear();
    createInstance = spyOn(
      getStorageProviderRegistry(),
      'createProviderInstance'
    ).mockImplementation(async (row) => {
      const bucket = buckets.get(row.id) ?? new FakeStorageProvider();
      buckets.set(row.id, bucket);
      return bucket;
    });
    await seedCar(ctx, OWN_CAR);
    member = await createInvitee(ctx, 'purge-photo-member');
    await shareCar(ctx, OWN_CAR, member, 'editor');
    const run = crypto.randomUUID();
    mine = `pv-leaver-${run}`;
    theirs = `pv-recipient-${run}`;
    await connectStorage(ctx.user.id, mine);
    await connectStorage(member.id, theirs);
    await storedPhoto();
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: OWN_CAR,
      toUserId: member.id,
      copyPhotos: true,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    const accepted = await member.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  });

  afterEach(() => {
    createInstance.mockRestore();
  });

  test('wait until the copy finishes, then the recipient still reads them after the purge', async () => {
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('photos_elsewhere');
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [mine])).toEqual([
      { id: mine },
    ]);
    expect(await ctx.sql.all('SELECT ref_id FROM photo_hand_overs')).toEqual([
      { ref_id: 'ref-ph-purge' },
    ]);
    expect(await (await thumbnail()).text()).toBe(BYTES);

    await processBatch();
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');

    expect(await stillThere(ctx.user.id)).toBe(false);
    const res = await thumbnail();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(BYTES);
    expect(
      await ctx.sql.all("SELECT provider_id, status FROM photo_refs WHERE photo_id = 'ph-purge'")
    ).toEqual([{ provider_id: theirs, status: 'active' }]);
  });

  test("a ref another account's photo keeps at the leaver's storage blocks the purge after its hand-over record is gone", async () => {
    await ctx.sql.run('DELETE FROM photo_hand_overs');
    await markDue(ctx.user.id);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('photos_elsewhere');

    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [mine])).toEqual([
      { id: mine },
    ]);
    expect(
      await ctx.sql.all("SELECT provider_id FROM photo_refs WHERE photo_id = 'ph-purge'")
    ).toEqual([{ provider_id: mine }]);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });
});

describe("photo refs at the leaving storage, by the owner of the photo's record", () => {
  const STORAGE = 'leaving-storage';
  const OTHERS_CAR = 'purge-others-car';
  let other: Invitee;

  const othersRecords: Record<string, string> = {
    vehicle: OTHERS_CAR,
    expense: 'purge-others-expense',
    odometer_entry: 'purge-others-reading',
    insurance_policy: 'purge-others-policy',
    insurance_claim: 'purge-others-claim',
  };

  async function photoAtLeavingStorage(
    id: string,
    owner: string,
    entityType: string,
    entityId: string
  ): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, ?, ?, 'a.jpg', 'image/jpeg', 3)",
      [id, owner, entityType, entityId]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, 'VROOM/a.jpg', 'active')",
      [`${id}-ref`, id, STORAGE]
    );
  }

  const rowsAtStorage = () =>
    ctx.sql.all<{ id: string }>('SELECT id FROM photo_refs WHERE provider_id = ? ORDER BY id', [
      STORAGE,
    ]);

  beforeEach(async () => {
    other = await createInvitee(ctx, 'purge-photo-other');
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, 'storage', 's3', 'Bucket', '', 'active')",
      [STORAGE, ctx.user.id]
    );
    await seedCar(ctx, OWN_CAR);
    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'VW', 'Up', 2020)",
      [OTHERS_CAR, other.id]
    );
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('purge-others-expense', ?, ?, 'fuel', 1767225600, 4200)",
      [OTHERS_CAR, other.id]
    );
    await ctx.sql.run(
      "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES ('purge-others-reading', ?, ?, 1000, 1767225600)",
      [OTHERS_CAR, other.id]
    );
    await ctx.sql.run(
      "INSERT INTO insurance_policies (id, user_id, company) VALUES ('purge-others-policy', ?, 'Mutual')",
      [other.id]
    );
    await ctx.sql.run(
      "INSERT INTO insurance_claims (id, policy_id, claim_date, claim_type) VALUES ('purge-others-claim', 'purge-others-policy', 1767225600, 'collision')"
    );
    await markDue(ctx.user.id);
  });

  for (const [entityType, entityId] of Object.entries(othersRecords)) {
    test(`a ref from a photo on another account's ${entityType} keeps the request blocked, whoever the photo row names`, async () => {
      await photoAtLeavingStorage('purge-ph', ctx.user.id, entityType, entityId);
      const before = await ownedCounts(ctx.user.id);

      expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('photos_elsewhere');

      expect(await stillThere(ctx.user.id)).toBe(true);
      expect(await ownedCounts(ctx.user.id)).toEqual(before);
      expect(await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [STORAGE])).toEqual([
        { id: STORAGE },
      ]);
      expect(await rowsAtStorage()).toEqual([{ id: 'purge-ph-ref' }]);
      expect(await deletedAudits(ctx.user.id)).toEqual([]);
      expect(
        await ctx.sql.all('SELECT deletion_due_at AS due FROM users WHERE id = ?', [ctx.user.id])
      ).toEqual([{ due: dueSecond() }]);
    });
  }

  for (const [entityType, entityId] of Object.entries(othersRecords)) {
    test(`a photo row naming it on another account's ${entityType}, kept at that account's storage, keeps the request blocked`, async () => {
      await ctx.sql.run(
        "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES ('purge-other-storage', ?, 'storage', 's3', 'Bucket', '', 'active')",
        [other.id]
      );
      await ctx.sql.run(
        "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('purge-ph-named', ?, ?, ?, 'a.jpg', 'image/jpeg', 3)",
        [ctx.user.id, entityType, entityId]
      );
      await ctx.sql.run(
        "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('purge-ph-named-ref', 'purge-ph-named', 'purge-other-storage', 'VROOM/a.jpg', 'active')"
      );

      expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('photos_elsewhere');

      expect(await stillThere(ctx.user.id)).toBe(true);
      expect(
        await ctx.sql.all("SELECT id, user_id FROM photos WHERE id = 'purge-ph-named'")
      ).toEqual([{ id: 'purge-ph-named', user_id: ctx.user.id }]);
      expect(await deletedAudits(ctx.user.id)).toEqual([]);
    });
  }

  test('a photo row naming it whose record is gone does not block, and goes with the account', async () => {
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('purge-ph-orphan', ?, 'vehicle', 'purge-gone-car', 'a.jpg', 'image/jpeg', 3)",
      [ctx.user.id]
    );
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await ctx.sql.all("SELECT id FROM photos WHERE id = 'purge-ph-orphan'")).toEqual([]);
  });

  test('a ref from a photo on its own car goes with the account, even when the photo row names someone else', async () => {
    await photoAtLeavingStorage('purge-ph-mine', ctx.user.id, 'vehicle', OWN_CAR);
    await photoAtLeavingStorage('purge-ph-named-other', other.id, 'vehicle', OWN_CAR);

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');

    expect(await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [STORAGE])).toEqual([]);
    expect(await rowsAtStorage()).toEqual([]);
    expect(
      await ctx.sql.all(
        "SELECT id FROM photos WHERE id IN ('purge-ph-mine', 'purge-ph-named-other')"
      )
    ).toEqual([]);
  });

  test("a photo on another account's car kept at that account's own storage does not block", async () => {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES ('purge-other-storage', ?, 'storage', 's3', 'Bucket', '', 'active')",
      [other.id]
    );
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('purge-ph-theirs', ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 3)",
      [other.id, OTHERS_CAR]
    );
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('purge-ph-theirs-ref', 'purge-ph-theirs', 'purge-other-storage', 'VROOM/a.jpg', 'active')"
    );

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');

    expect(
      await ctx.sql.all("SELECT id, photo_id FROM photo_refs WHERE id = 'purge-ph-theirs-ref'")
    ).toEqual([{ id: 'purge-ph-theirs-ref', photo_id: 'purge-ph-theirs' }]);
  });
});

describe('expenses a former member added on cars that stay', () => {
  const CARS = ['former-car-1', 'former-car-2', 'former-car-3', 'former-car-4'];
  let former: Invitee;

  interface Attribution {
    id: string;
    vehicle: string;
    by: string | null;
    deletedAt: number | null;
  }

  async function attribution(where: string, value: string): Promise<Attribution[]> {
    const rows = await ctx.sql.all<{
      id: string;
      vehicle: string;
      by: string | null;
      deleted_at: number | string | null;
    }>(
      `SELECT id, vehicle_id AS vehicle, created_by AS by, created_by_deleted_at AS deleted_at FROM expenses WHERE ${where} = ? ORDER BY vehicle_id, id`,
      [value]
    );
    return rows.map(({ deleted_at, ...row }) => ({
      ...row,
      deletedAt: deleted_at == null ? null : Number(deleted_at),
    }));
  }

  beforeEach(async () => {
    former = await createInvitee(ctx, 'purge-former-member');
    for (const car of CARS) await seedCar(ctx, car);
    await ctx.sql.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) VALUES ('former-single', ?, ?, ?, 'fuel', 1767225600, 4200)",
      [CARS[0], ctx.user.id, former.id]
    );
    for (const [i, car] of CARS.slice(0, 2).entries()) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, group_id, group_total, split_method) VALUES (?, ?, ?, ?, 'maintenance', 1767225600, 4200, 'former-split', 8400, 'even')",
        [`former-leg-${i}`, car, ctx.user.id, former.id]
      );
    }
    await markDue(former.id);
    expect(await purgeAccount(former.id, atSecond(dueSecond()))).toBe('purged');
  });

  test('stay credited to a former member when the car changes hands', async () => {
    expect(await attribution('id', 'former-single')).toEqual([
      { id: 'former-single', vehicle: CARS[0], by: null, deletedAt: dueSecond() },
    ]);
    const next = await createInvitee(ctx, 'purge-next-owner');
    await shareCar(ctx, CARS[0], next, 'viewer');
    const offer = await ctx.authed('POST', '/api/v1/transfers', {
      vehicleId: CARS[0],
      toUserId: next.id,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    const accepted = await next.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    expect(await attribution('id', 'former-single')).toEqual([
      { id: 'former-single', vehicle: CARS[0], by: null, deletedAt: dueSecond() },
    ]);
  });

  test('every leg of a split the former member added is credited to a former member', async () => {
    const legs = await attribution('group_id', 'former-split');
    expect(legs.map(({ vehicle, by, deletedAt }) => ({ vehicle, by, deletedAt }))).toEqual([
      { vehicle: CARS[0], by: null, deletedAt: dueSecond() },
      { vehicle: CARS[1], by: null, deletedAt: dueSecond() },
    ]);
  });
});

describe('the version the former-member attribution writes', () => {
  test('each row it credits gets a later version than its own, and never one behind the clock', async () => {
    const former = await createInvitee(ctx, 'purge-version-member');
    await seedCar(ctx, OWN_CAR);
    const ahead = requestedSecond + 3600;
    for (const [id, updatedAt] of [
      ['version-ahead', ahead],
      ['version-old', 1767225600],
      ['version-unset', null],
    ] as const) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, updated_at) VALUES (?, ?, ?, ?, 'fuel', 1767225600, 4200, ?)",
        [id, OWN_CAR, ctx.user.id, former.id, updatedAt]
      );
    }
    await markDue(former.id);
    const clock = Math.floor(Date.now() / 1000);

    expect(await purgeAccount(former.id, atSecond(dueSecond()))).toBe('purged');

    const rows = await ctx.sql.all<{ id: string; updated_at: number | string }>(
      'SELECT id, updated_at FROM expenses WHERE id LIKE ? ORDER BY id',
      ['version-%']
    );
    const version = new Map(rows.map((row) => [row.id, Number(row.updated_at)]));
    expect(version.get('version-ahead')).toBe(ahead + 1);
    expect(version.get('version-old')).toBeGreaterThanOrEqual(clock);
    expect(version.get('version-unset')).toBeGreaterThanOrEqual(clock);
  });
});

describe('a server-wide AI provider at the leaving account', () => {
  const LLM = 'purge-leaving-llm';
  const VLM = 'purge-leaving-vlm';

  async function provider(id: string, owner: string, domain: 'llm' | 'vlm'): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES (?, ?, ?, 'openai', 'AI', '', 'active')",
      [id, owner, domain]
    );
  }

  async function serverUses(column: 'ai_llm_provider_id' | 'ai_vision_provider_id', id: string) {
    await ctx.sql.run(
      `INSERT INTO server_settings (id, ${column}) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET ${column} = excluded.${column}`,
      [id]
    );
  }

  const bindings = () =>
    ctx.sql.all<{ llm: string | null; vlm: string | null }>(
      'SELECT ai_llm_provider_id AS llm, ai_vision_provider_id AS vlm FROM server_settings WHERE id = 1'
    );

  beforeEach(async () => {
    await provider(LLM, ctx.user.id, 'llm');
    await provider(VLM, ctx.user.id, 'vlm');
    await markDue(ctx.user.id);
  });

  for (const [column, id] of [
    ['ai_llm_provider_id', LLM],
    ['ai_vision_provider_id', VLM],
  ] as const) {
    test(`the server's ${column} at its provider keeps the request blocked and the binding in place`, async () => {
      await serverUses(column, id);
      const before = await bindings();

      expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('server_ai_provider');

      expect(await stillThere(ctx.user.id)).toBe(true);
      expect(await bindings()).toEqual(before);
      expect(await ctx.sql.all('SELECT id FROM user_providers WHERE id = ?', [id])).toEqual([
        { id },
      ]);
      expect(await deletedAudits(ctx.user.id)).toEqual([]);
    });
  }

  test("a server binding at another account's provider does not block, and stays", async () => {
    const other = await createInvitee(ctx, 'purge-ai-other');
    await provider('purge-other-llm', other.id, 'llm');
    await serverUses('ai_llm_provider_id', 'purge-other-llm');

    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');

    expect((await bindings())[0]?.llm).toBe('purge-other-llm');
  });
});

describe('blocked requests ahead in the queue', () => {
  const ELIGIBLE = 'purge-blocked-zzz-eligible';

  test('a full batch of blocked requests does not hold back an eligible one due the same second', async () => {
    const db = appContext().asyncDb;
    const sharee = await createInvitee(ctx, 'purge-sharee');
    for (let i = 0; i < PURGE_BATCH_SIZE; i++) {
      const id = `purge-blocked-${String(i).padStart(3, '0')}`;
      await db.insert(users).values({
        id,
        email: `${id}@test.invalid`,
        displayName: id,
        deletionRequestedAt: atSecond(requestedSecond - WEEK_SECONDS),
        deletionDueAt: atSecond(requestedSecond),
      });
      await db
        .insert(vehicles)
        .values({ id: `${id}-car`, userId: id, make: 'VW', model: 'Up', year: 2020 });
      await db.insert(vehicleShares).values({
        id: `${id}-share`,
        vehicleId: `${id}-car`,
        ownerId: id,
        sharedWithId: sharee.id,
        level: 'viewer',
        status: 'accepted',
      });
    }
    await db.insert(users).values({
      id: ELIGIBLE,
      email: `${ELIGIBLE}@test.invalid`,
      displayName: ELIGIBLE,
      deletionRequestedAt: atSecond(requestedSecond - WEEK_SECONDS),
      deletionDueAt: atSecond(requestedSecond),
    });

    const tally = await purgeDueDeletions(atSecond(requestedSecond + 60));

    expect(tally).toEqual({
      purged: 1,
      not_due: 0,
      shared: PURGE_BATCH_SIZE,
      last_admin: 0,
      photos_elsewhere: 0,
      server_ai_provider: 0,
      expenses_moved: 0,
      failed: 0,
    });
    expect(await stillThere(ELIGIBLE)).toBe(false);
    const blocked = await ctx.sql.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM users WHERE id LIKE 'purge-blocked-%'"
    );
    expect(Number(blocked?.n)).toBe(PURGE_BATCH_SIZE);
  });
});

describe('the deletion audit', () => {
  test('one system audit row records the purge', async () => {
    await markDue(ctx.user.id);
    expect(await purgeAccount(ctx.user.id, atSecond(dueSecond()))).toBe('purged');
    expect(await deletedAudits(ctx.user.id)).toEqual([
      { action: 'account.deleted', actor: null, kind: 'system' },
    ]);
  });

  test('a refused account delete leaves no completion audit', async () => {
    await seedCar(ctx, OWN_CAR);
    await seedOwnExpense(OWN_CAR);
    await markDue(ctx.user.id);
    const before = await ownedCounts(ctx.user.id);
    const restore = await failWrites(ctx.sql, {
      name: 'purge_refuse_delete',
      table: 'users',
      event: 'DELETE',
      message: 'delete refused',
      when: `OLD.id = '${ctx.user.id}'`,
    });
    try {
      expect((await purgeDueDeletions(atSecond(dueSecond()))).failed).toBe(1);
    } finally {
      await restore();
    }
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await ownedCounts(ctx.user.id)).toEqual(before);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });

  test('a refused audit row rolls the purge back', async () => {
    await seedCar(ctx, OWN_CAR);
    await seedOwnExpense(OWN_CAR);
    await markDue(ctx.user.id);
    const before = await ownedCounts(ctx.user.id);
    const restore = await failWrites(ctx.sql, {
      name: 'purge_refuse_audit',
      table: 'audit_events',
      event: 'INSERT',
      message: 'audit refused',
      when: "NEW.action = 'account.deleted'",
    });
    try {
      expect((await purgeDueDeletions(atSecond(dueSecond()))).failed).toBe(1);
    } finally {
      await restore();
    }
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(await ownedCounts(ctx.user.id)).toEqual(before);
    expect(await deletedAudits(ctx.user.id)).toEqual([]);
  });
});

describe('the daily cleanup job', () => {
  const cleanupOk = () => jobStatuses().find((job) => job.name === 'session_cleanup')?.lastOk;

  beforeEach(() => {
    resetJobStatusesForTest();
  });

  test('purges an account whose deadline has passed', async () => {
    await markDue(ctx.user.id, requestedSecond - 60);
    await purgeExpiredSessions();
    expect(await stillThere(ctx.user.id)).toBe(false);
    expect(cleanupOk()).toBe(true);
  });

  test('a blocked request alone leaves the run reported as fine', async () => {
    const member = await createInvitee(ctx, 'purge-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    await markDue(ctx.user.id, requestedSecond - 60);
    await purgeExpiredSessions();
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(cleanupOk()).toBe(true);
  });

  test('reports the run as failed when a due purge fails and rolls back', async () => {
    await markDue(ctx.user.id, requestedSecond - 60);
    const restore = await failWrites(ctx.sql, {
      name: 'purge_job_refuse_audit',
      table: 'audit_events',
      event: 'INSERT',
      message: 'audit refused',
      when: "NEW.action = 'account.deleted'",
    });
    try {
      await purgeExpiredSessions();
    } finally {
      await restore();
    }
    expect(await stillThere(ctx.user.id)).toBe(true);
    expect(cleanupOk()).toBe(false);
  });
});

describe('the demo garage', () => {
  test('is never purged, even with a deadline set', async () => {
    await appContext()
      .asyncDb.insert(users)
      .values({ id: DEMO_USER_ID, email: 'demo-purge@test.invalid', displayName: 'Demo' });
    await markDue(DEMO_USER_ID);
    expect(await purgeAccount(DEMO_USER_ID, atSecond(dueSecond()))).toBe('not_due');
    expect((await purgeDueDeletions(atSecond(dueSecond()))).purged).toBe(0);
    expect(await stillThere(DEMO_USER_ID)).toBe(true);
  });
});
