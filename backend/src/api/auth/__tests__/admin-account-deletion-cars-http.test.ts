import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { assignServerRole, builtInRoleId, shareRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import * as audit from '../../audit/audit-log';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { processBatch } from '../../providers/sync-worker';
import { HAND_OVER_CHOICES_PER_CAR } from '../admin-deletion-cars';
import { purgeAccount } from '../deletion-purge';

const DAY_MS = 24 * 60 * 60 * 1000;
const config = CONFIG as { allowFakeStorageProvider: boolean };

interface CarToResolve {
  id: string;
  name: string;
  people: number;
  invites: number;
  sharedWith: { id: string; name: string }[];
  offeredTo: string | null;
  archived: boolean;
}

interface AdminPreview {
  sharedVehicleCount: number;
  sharedCars: CarToResolve[];
}

interface AuditRow {
  action: string;
  actor_user_id: string | null;
}

let ctx: TestApp;
let admin: RequestFn;
let startMs: number;
let previousFake: boolean;

beforeEach(async () => {
  previousFake = config.allowFakeStorageProvider;
  config.allowFakeStorageProvider = true;
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  admin = ctx.authed;
  startMs = Math.floor(Date.now() / 1000) * 1000 + 400;
  setSystemTime(new Date(startMs));
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  config.allowFakeStorageProvider = previousFake;
  return ctx.close();
});

const deletionPath = (id: string) => `/api/v1/admin/users/${id}/deletion`;

function scheduleAs(as: RequestFn, target: Invitee) {
  return as('POST', deletionPath(target.id), { confirm: target.email });
}

function handOverAs(as: RequestFn, owner: Invitee, vehicleId: string, toUserId: string) {
  return as('POST', `${deletionPath(owner.id)}/hand-over`, { vehicleId, toUserId });
}

function deleteCarAs(as: RequestFn, owner: Invitee, vehicleId: string) {
  return as('DELETE', `${deletionPath(owner.id)}/car?${new URLSearchParams({ vehicleId })}`);
}

async function previewOf(owner: Invitee): Promise<AdminPreview> {
  const res = await admin('GET', deletionPath(owner.id));
  const body = await json<DataEnvelope<AdminPreview>>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

async function auditsAbout(id: string): Promise<AuditRow[]> {
  return ctx.sql.all<AuditRow>(
    'SELECT action, actor_user_id FROM audit_events WHERE target_id = ? ORDER BY occurred_at, action',
    [id]
  );
}

async function carExists(id: string): Promise<boolean> {
  return Boolean(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [id]));
}

async function openOffers(vehicleId: string): Promise<{ to_user_id: string }[]> {
  return ctx.sql.all<{ to_user_id: string }>(
    "SELECT to_user_id FROM vehicle_transfers WHERE vehicle_id = ? AND status = 'pending'",
    [vehicleId]
  );
}

async function allowServer(userId: string, permission: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'server', NULL, ?, 'allow')",
    [`po-${userId}-${permission}`, userId, permission]
  );
}

async function deleterOnly(prefix: string): Promise<Invitee> {
  const deleter = await createInvitee(ctx, prefix, 'Deleter');
  await allowServer(deleter.id, 'server.users.delete');
  return deleter;
}

async function shareFrom(
  ownerId: string,
  vehicleId: string,
  member: Invitee,
  status = 'accepted'
): Promise<void> {
  await ctx.sql.run(
    'INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      `share-${vehicleId}-${member.id}`,
      vehicleId,
      ownerId,
      member.id,
      'editor',
      status,
      member.email,
    ]
  );
  if (status !== 'accepted') return;
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${vehicleId}-${member.id}`, member.id, shareRoleId('editor'), vehicleId, ownerId]
  );
}

async function ownerWithSharedCar(prefix: string, carId: string) {
  const owner = await createInvitee(ctx, prefix);
  const sharee = await createInvitee(ctx, `${prefix}-sharee`, 'Ben');
  await seedCar(ctx, carId, owner.id);
  await shareFrom(owner.id, carId, sharee);
  return { owner, sharee };
}

async function connectStorage(userId: string, providerId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES (?, ?, 'storage', 'fake', 'Fake', '', ?, 'active')",
    [providerId, userId, JSON.stringify({ providerRootPath: 'VROOM' })]
  );
  const storage = JSON.stringify({
    defaults: { vehicle_photos: providerId },
    providerCategories: { [providerId]: { vehicle_photos: { enabled: true, folderPath: 'Cars' } } },
  });
  await ctx.sql.run(
    'INSERT INTO user_preferences (user_id, storage_config) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET storage_config = excluded.storage_config',
    [userId, storage]
  );
}

async function storedCarPhoto(
  photoId: string,
  vehicleId: string,
  owner: string,
  providerId: string
) {
  const provider = await getStorageProviderRegistry().getProvider(providerId, owner);
  const stored = await provider.upload({
    buffer: Buffer.from('car-photo-bytes'),
    fileName: `${photoId}.jpg`,
    mimeType: 'image/jpeg',
    entityType: 'vehicle',
    entityId: vehicleId,
    pathHint: 'VROOM/Cars',
  });
  await ctx.sql.run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 15)",
    [photoId, owner, vehicleId]
  );
  await ctx.sql.run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
    [`ref-${photoId}`, photoId, providerId, stored.externalId]
  );
}

describe('the cars an admin deletion must resolve', () => {
  test('are the cars the purge would refuse: any share row or an open offer', async () => {
    const owner = await createInvitee(ctx, 'leftovers');
    const people = await Promise.all(
      ['declined', 'revoked'].map((name) => createInvitee(ctx, `${name}-one`))
    );
    for (const car of ['car-declined', 'car-revoked', 'car-plain'])
      await seedCar(ctx, car, owner.id);
    await shareFrom(owner.id, 'car-declined', people[0] as Invitee, 'declined');
    await shareFrom(owner.id, 'car-revoked', people[1] as Invitee, 'revoked');

    const preview = await previewOf(owner);

    expect(preview.sharedVehicleCount).toBe(2);
    expect(preview.sharedCars.map((car) => [car.id, car.people, car.sharedWith])).toEqual([
      ['car-declined', 0, []],
      ['car-revoked', 0, []],
    ]);
    const refused = await scheduleAs(admin, owner);
    expect(refused.status).toBe(409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe('SHARED_VEHICLES');
    expect(await auditsAbout(owner.id)).toEqual([]);

    for (const car of ['car-declined', 'car-revoked']) {
      expect((await deleteCarAs(admin, owner, car)).status).toBe(200);
    }
    expect((await scheduleAs(admin, owner)).status).toBe(200);
    expect(await purgeAccount(owner.id, new Date(startMs + 8 * DAY_MS))).toBe('purged');
  });

  test('list at most a bounded set of people to hand each car to, never the acting admin', async () => {
    const owner = await createInvitee(ctx, 'crowded');
    await seedCar(ctx, 'crowded-car', owner.id);
    const me = { id: ctx.user.id, email: ctx.user.email } as Invitee;
    await shareFrom(owner.id, 'crowded-car', me);
    for (let i = 0; i < HAND_OVER_CHOICES_PER_CAR + 2; i++) {
      const member = await createInvitee(ctx, `crowd-${String(i).padStart(2, '0')}`, `P${i}`);
      await shareFrom(owner.id, 'crowded-car', member);
    }

    const [car] = (await previewOf(owner)).sharedCars;

    expect(car?.people).toBe(HAND_OVER_CHOICES_PER_CAR + 3);
    expect(car?.sharedWith).toHaveLength(HAND_OVER_CHOICES_PER_CAR);
    expect(car?.sharedWith.map((person) => person.id)).not.toContain(ctx.user.id);
  });
});

describe('handing a shared car over during an admin deletion', () => {
  test('offers it to the sharee, keeping everything, and once accepted the deletion goes ahead', async () => {
    const { owner, sharee } = await ownerWithSharedCar('handing', 'handed-car');

    const offered = await handOverAs(admin, owner, 'handed-car', sharee.id);

    expect(offered.status, await offered.clone().text()).toBe(200);
    const transfer = await ctx.sql.get<Record<string, unknown>>(
      "SELECT id, from_user_id, old_owner_stays, copy_roles, reminders, copy_insurance_costs, copy_photos FROM vehicle_transfers WHERE vehicle_id = 'handed-car' AND status = 'pending'"
    );
    expect(transfer?.from_user_id).toBe(owner.id);
    expect(
      [
        transfer?.old_owner_stays,
        transfer?.copy_roles,
        transfer?.copy_insurance_costs,
        transfer?.copy_photos,
      ].map(Boolean)
    ).toEqual([false, true, true, true]);
    expect(transfer?.reminders).toBe('copy');
    expect((await previewOf(owner)).sharedCars[0]?.offeredTo).toBe('Ben');
    expect((await scheduleAs(admin, owner)).status).toBe(409);

    const accepted = await sharee.request('POST', `/api/v1/transfers/${transfer?.id}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    setSystemTime(new Date(startMs + 1000));

    expect((await scheduleAs(admin, owner)).status).toBe(200);
    expect((await auditsAbout(owner.id)).map((row) => [row.action, row.actor_user_id])).toEqual([
      ['account.shared_car_offered', ctx.user.id],
      ['account.deletion_scheduled', ctx.user.id],
    ]);
  });

  test('a photographed car goes through hand-over, copy, grace and purge', async () => {
    const { owner, sharee } = await ownerWithSharedCar('photo-owner', 'photo-car');
    const run = crypto.randomUUID();
    await connectStorage(owner.id, `pv-old-${run}`);
    await connectStorage(sharee.id, `pv-new-${run}`);
    await storedCarPhoto('photo-1', 'photo-car', owner.id, `pv-old-${run}`);

    expect((await handOverAs(admin, owner, 'photo-car', sharee.id)).status).toBe(200);
    const transfer = await ctx.sql.get<{ id: string }>(
      "SELECT id FROM vehicle_transfers WHERE vehicle_id = 'photo-car' AND status = 'pending'"
    );
    const accepted = await sharee.request('POST', `/api/v1/transfers/${transfer?.id}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    await processBatch();
    setSystemTime(new Date(startMs + 1000));
    expect((await scheduleAs(admin, owner)).status).toBe(200);

    expect(await purgeAccount(owner.id, new Date(startMs + 8 * DAY_MS))).toBe('purged');
    const photo = await ctx.sql.get<{ user_id: string }>(
      "SELECT user_id FROM photos WHERE id = 'photo-1'"
    );
    expect(photo?.user_id).toBe(sharee.id);
  });

  test('the acting admin cannot take the car over themselves', async () => {
    const owner = await createInvitee(ctx, 'self-dealing');
    await seedCar(ctx, 'self-car', owner.id);
    await shareFrom(owner.id, 'self-car', { id: ctx.user.id, email: ctx.user.email } as Invitee);

    const res = await handOverAs(admin, owner, 'self-car', ctx.user.id);

    expect(res.status).toBe(400);
    expect(await openOffers('self-car')).toEqual([]);
    expect(await auditsAbout(owner.id)).toEqual([]);
  });

  test('an offer whose audit row fails is not sent', async () => {
    const { owner, sharee } = await ownerWithSharedCar('audit-fails', 'audited-car');
    const failing = spyOn(audit, 'recordAudit').mockRejectedValueOnce(new Error('audit down'));
    try {
      expect((await handOverAs(admin, owner, 'audited-car', sharee.id)).status).toBe(500);
    } finally {
      failing.mockRestore();
    }
    expect(await openOffers('audited-car')).toEqual([]);
    expect(await auditsAbout(owner.id)).toEqual([]);
  });
});

describe('deleting a shared car during an admin deletion', () => {
  test('removes it, marks the owner’s data changed, and then the deletion goes ahead', async () => {
    const { owner } = await ownerWithSharedCar('deleting', 'doomed-car');

    const res = await deleteCarAs(admin, owner, 'doomed-car');

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await carExists('doomed-car')).toBe(false);
    const changed = await ctx.sql.get<{ at: unknown }>(
      'SELECT last_data_change_date AS at FROM sync_state WHERE user_id = ?',
      [owner.id]
    );
    expect(changed?.at ?? null).not.toBeNull();
    setSystemTime(new Date(startMs + 1000));
    expect((await scheduleAs(admin, owner)).status).toBe(200);
    expect((await auditsAbout(owner.id)).map((row) => [row.action, row.actor_user_id])).toEqual([
      ['account.shared_car_deleted', ctx.user.id],
      ['account.deletion_scheduled', ctx.user.id],
    ]);
  });

  test('a car whose audit row fails stays', async () => {
    const { owner } = await ownerWithSharedCar('delete-audit-fails', 'kept-car');
    const failing = spyOn(audit, 'recordAudit').mockRejectedValueOnce(new Error('audit down'));
    try {
      expect((await deleteCarAs(admin, owner, 'kept-car')).status).toBe(500);
    } finally {
      failing.mockRestore();
    }
    expect(await carExists('kept-car')).toBe(true);
    expect(await auditsAbout(owner.id)).toEqual([]);
  });

  test('car ids with reserved URL characters name exactly that car', async () => {
    const owner = await createInvitee(ctx, 'odd-ids');
    const sharee = await createInvitee(ctx, 'odd-sharee');
    const odd = ['..', '../decoy', 'a/b?c#d', '%2E%2E'];
    for (const id of [...odd, 'decoy']) {
      await seedCar(ctx, id, owner.id);
      await shareFrom(owner.id, id, sharee);
    }

    expect((await handOverAs(admin, owner, 'a/b?c#d', sharee.id)).status).toBe(200);
    expect(await openOffers('a/b?c#d')).toHaveLength(1);
    for (const id of ['..', '../decoy', '%2E%2E']) {
      expect((await deleteCarAs(admin, owner, id)).status).toBe(200);
      expect(await carExists(id)).toBe(false);
    }
    expect(await carExists('decoy')).toBe(true);
    expect(await carExists('a/b?c#d')).toBe(true);
  });
});

describe('the server refuses an admin car action and changes nothing', () => {
  test('on cars that are not the account’s own linked cars', async () => {
    const owner = await createInvitee(ctx, 'scoped');
    const sharee = await createInvitee(ctx, 'scoped-sharee');
    await seedCar(ctx, 'unshared-car', owner.id);
    await seedCar(ctx, 'someone-elses', sharee.id);
    await shareFrom(sharee.id, 'someone-elses', owner);

    expect((await deleteCarAs(admin, owner, 'unshared-car')).status).toBe(404);
    expect((await deleteCarAs(admin, owner, 'someone-elses')).status).toBe(404);
    expect((await handOverAs(admin, owner, 'someone-elses', owner.id)).status).toBe(404);
    expect(await carExists('unshared-car')).toBe(true);
    expect(await carExists('someone-elses')).toBe(true);
    expect(await auditsAbout(owner.id)).toEqual([]);
  });

  test('for an account that outranks the caller, even when it is turned off', async () => {
    const deleter = await deleterOnly('car-deleter');
    const other = await createInvitee(ctx, 'car-admin');
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES (?, ?, ?, NULL)',
      [`ra-admin-${other.id}`, other.id, builtInRoleId('admin')]
    );
    await ctx.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [other.id]);
    const sharee = await createInvitee(ctx, 'car-sharee');
    await seedCar(ctx, 'admin-car', other.id);
    await shareFrom(other.id, 'admin-car', sharee);

    expect(
      (await deleter.request('DELETE', `${deletionPath(other.id)}/car?vehicleId=admin-car`)).status
    ).toBe(403);
    expect((await handOverAs(deleter.request, other, 'admin-car', sharee.id)).status).toBe(403);
    expect(await carExists('admin-car')).toBe(true);
    expect(await openOffers('admin-car')).toEqual([]);
    expect(await auditsAbout(other.id)).toEqual([]);
  });

  test('for the last full admin, before the car changes', async () => {
    const manager = await deleterOnly('car-manager');
    await allowServer(manager.id, 'server.roles.manage');
    const sharee = await createInvitee(ctx, 'last-sharee');
    await seedCar(ctx, 'last-admin-car', ctx.user.id);
    await shareFrom(ctx.user.id, 'last-admin-car', sharee);
    const me = { id: ctx.user.id, email: ctx.user.email } as Invitee;

    const deleted = await deleteCarAs(manager.request, me, 'last-admin-car');
    const offered = await handOverAs(manager.request, me, 'last-admin-car', sharee.id);

    for (const res of [deleted, offered]) {
      expect(res.status).toBe(409);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe('LAST_ADMIN');
    }
    expect(await carExists('last-admin-car')).toBe(true);
    expect(await openOffers('last-admin-car')).toEqual([]);
    expect(await auditsAbout(ctx.user.id)).toEqual([]);
  });
});
