import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';

interface Offer {
  id: string;
  vehicleId: string;
  vehicleName: string;
  direction: 'incoming' | 'outgoing';
  personName: string | null;
  toUserId?: string;
  fromUserId?: string;
  oldOwnerStays: boolean;
  copyRoles: boolean;
  reminders: string;
  copyInsuranceCosts: boolean;
  copyPhotos: boolean;
}

let ctx: TestApp;
let vehicleId: string;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, {
    nickname: 'Blue Fit',
    extra: { licensePlate: 'ABC123' },
  });
  member = await createInvitee(ctx, 'transfer-member', 'Sam');
  await shareCar(ctx, vehicleId, member, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function offer(body: Record<string, unknown> = {}) {
  return ctx.authed('POST', '/api/v1/transfers', {
    vehicleId,
    toUserId: member.id,
    ...body,
  });
}

async function offered(body: Record<string, unknown> = {}): Promise<Offer> {
  const res = await offer(body);
  const parsed = await json<DataEnvelope<Offer>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data;
}

interface Overview {
  offers: Offer[];
  photoCopies: unknown[];
  rules: Record<string, string>;
}

async function overview(request: Invitee['request']): Promise<Overview> {
  const res = await request('GET', '/api/v1/transfers');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Overview>>(res)).data;
}

async function list(request: Invitee['request']): Promise<Offer[]> {
  return (await overview(request)).offers;
}

async function message(res: Response): Promise<string> {
  return ((await res.json()) as { error: { message: string } }).error.message;
}

async function noticeKinds(userId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ kind: string }>(
    'SELECT kind FROM share_notifications WHERE user_id = ?',
    [userId]
  );
  return rows.map((row) => row.kind).sort();
}

describe('offering a car to someone it is shared with', () => {
  test('stores the four hand-over choices and tells the recipient', async () => {
    const sent = await offered({
      oldOwnerStays: true,
      copyRoles: false,
      reminders: 'remove',
      copyInsuranceCosts: true,
      copyPhotos: true,
    });
    expect(sent).toMatchObject({
      vehicleId,
      vehicleName: 'Blue Fit',
      direction: 'outgoing',
      personName: 'Sam',
      toUserId: member.id,
      oldOwnerStays: true,
      copyRoles: false,
      reminders: 'remove',
      copyInsuranceCosts: true,
      copyPhotos: true,
    });
    expect(await noticeKinds(member.id)).toEqual(['transfer_offered']);

    const incoming = await list(member.request);
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({
      id: sent.id,
      direction: 'incoming',
      personName: ctx.user.displayName,
    });
    expect(incoming[0]).not.toHaveProperty('toUserId');
    expect(incoming[0]).not.toHaveProperty('fromUserId');
    expect((await list(ctx.authed)).map((o) => o.id)).toEqual([sent.id]);
  });

  test('tells the recipient how many open invitations come with the car', async () => {
    const invited = await createInvitee(ctx, 'transfer-invited-later');
    const pending = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: invited.email,
      level: 'viewer',
    });
    expect(pending.status).toBe(201);
    const sent = await offered();
    const seen = await overview(member.request);
    expect(seen.offers).toMatchObject([{ id: sent.id, pendingInvites: 1 }]);
    expect(seen.photoCopies).toEqual([]);
    expect(seen.rules).toEqual({
      photosNotCopied: 'keep',
      copiedOriginals: 'keep',
      pendingInvites: 'move',
    });
    expect((await list(ctx.authed))[0]).not.toHaveProperty('pendingInvites');
  });

  test('uses the documented defaults', async () => {
    expect(await offered()).toMatchObject({
      oldOwnerStays: false,
      copyRoles: true,
      reminders: 'copy',
      copyInsuranceCosts: false,
      copyPhotos: false,
    });
  });

  test('only goes to someone who already has access', async () => {
    const stranger = await createInvitee(ctx, 'transfer-stranger');
    const invited = await createInvitee(ctx, 'transfer-invited');
    const pending = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: invited.email,
      level: 'viewer',
    });
    expect(pending.status).toBe(201);
    for (const toUserId of [stranger.id, invited.id, ctx.user.id, 'no-such-user']) {
      const res = await offer({ toUserId });
      expect(res.status, toUserId).toBe(400);
      expect(await message(res)).toBe('Choose someone who already has access to this car');
    }
    expect(await ctx.sql.all('SELECT id FROM vehicle_transfers')).toEqual([]);
  });

  test('is refused for an account that cannot own cars right now', async () => {
    await ctx.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [member.id]);
    expect((await offer()).status).toBe(400);

    const demo = await createInvitee(ctx, 'transfer-demo');
    await shareCar(ctx, vehicleId, demo, 'viewer');
    const { appContext } = await import('../../../app-context');
    const { assignServerRole } = await import('../../../permissions/grants');
    await assignServerRole(appContext().asyncDb, demo.id, 'demo');
    expect((await offer({ toUserId: demo.id })).status).toBe(400);
  });

  test('is blocked when the two accounts use different currencies', async () => {
    await ctx.sql.run(
      "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'EUR') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'EUR'",
      [member.id]
    );
    const res = await offer();
    expect(res.status).toBe(400);
    expect(await message(res)).toBe(
      'Sam uses EUR and you use USD. One of you needs to change currency first.'
    );
  });

  test('is refused when the recipient already has a car with the same plate', async () => {
    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year, license_plate) VALUES ('their-car', ?, 'Kia', 'Rio', 2020, 'ABC123')",
      [member.id]
    );
    expect((await offer()).status).toBe(409);
  });

  test('allows one open offer per car, and an expired one makes room', async () => {
    const first = await offered();
    expect((await offer()).status).toBe(409);
    await ctx.sql.run('UPDATE vehicle_transfers SET expires_at = 1 WHERE id = ?', [first.id]);
    expect(await list(member.request)).toEqual([]);
    const second = await offered();
    const rows = await ctx.sql.all<{ id: string; status: string }>(
      'SELECT id, status FROM vehicle_transfers ORDER BY status'
    );
    expect(rows).toEqual([
      { id: first.id, status: 'expired' },
      { id: second.id, status: 'pending' },
    ]);
  });

  test('is only for the owner of an active car', async () => {
    const coOwner = await createInvitee(ctx, 'transfer-co-owner');
    await shareCar(ctx, vehicleId, coOwner, 'co_owner');
    const asCoOwner = await coOwner.request('POST', '/api/v1/transfers', {
      vehicleId,
      toUserId: member.id,
    });
    expect(asCoOwner.status).toBe(403);
    const asMember = await member.request('POST', '/api/v1/transfers', {
      vehicleId,
      toUserId: coOwner.id,
    });
    expect(asMember.status).toBe(403);

    expect((await ctx.authed('PUT', `/api/v1/vehicles/${vehicleId}/archive`)).status).toBe(200);
    expect((await offer()).status).toBe(403);
    expect(await ctx.sql.all('SELECT id FROM vehicle_transfers')).toEqual([]);
  });

  test('is not found for someone outside the car', async () => {
    const stranger = await createInvitee(ctx, 'transfer-outsider');
    const res = await stranger.request('POST', '/api/v1/transfers', {
      vehicleId,
      toUserId: member.id,
    });
    expect(res.status).toBe(404);
    expect(await ctx.sql.all('SELECT id FROM vehicle_transfers')).toEqual([]);
  });
});

describe('answering or withdrawing an offer', () => {
  test('the owner withdraws it and the recipient is told', async () => {
    const sent = await offered();
    expect((await member.request('DELETE', `/api/v1/transfers/${sent.id}`)).status).toBe(404);
    const res = await ctx.authed('DELETE', `/api/v1/transfers/${sent.id}`);
    expect(res.status).toBe(200);
    expect(await noticeKinds(member.id)).toEqual(['transfer_cancelled', 'transfer_offered']);
    expect(await list(member.request)).toEqual([]);
    expect((await ctx.authed('DELETE', `/api/v1/transfers/${sent.id}`)).status).toBe(404);
  });

  test('the recipient declines it and the owner is told', async () => {
    const sent = await offered();
    expect((await ctx.authed('POST', `/api/v1/transfers/${sent.id}/decline`)).status).toBe(404);
    const res = await member.request('POST', `/api/v1/transfers/${sent.id}/decline`);
    expect(res.status).toBe(200);
    expect(await noticeKinds(ctx.user.id)).toEqual(['transfer_declined']);
    expect(await list(ctx.authed)).toEqual([]);
    const row = await ctx.sql.get<{ status: string; user_id: string }>(
      'SELECT t.status, v.user_id FROM vehicle_transfers t JOIN vehicles v ON v.id = t.vehicle_id'
    );
    expect(row).toEqual({ status: 'declined', user_id: ctx.user.id });
  });

  test('another member can neither withdraw nor decline it', async () => {
    const sent = await offered();
    const other = await createInvitee(ctx, 'transfer-other');
    await shareCar(ctx, vehicleId, other, 'co_owner');
    expect((await other.request('DELETE', `/api/v1/transfers/${sent.id}`)).status).toBe(404);
    expect((await other.request('POST', `/api/v1/transfers/${sent.id}/decline`)).status).toBe(404);
    expect(await list(other.request)).toEqual([]);
    expect((await list(member.request)).map((o) => o.id)).toEqual([sent.id]);
  });

  test('an expired offer can no longer be declined or withdrawn', async () => {
    const sent = await offered();
    await ctx.sql.run('UPDATE vehicle_transfers SET expires_at = 1 WHERE id = ?', [sent.id]);
    expect((await member.request('POST', `/api/v1/transfers/${sent.id}/decline`)).status).toBe(404);
    expect((await ctx.authed('DELETE', `/api/v1/transfers/${sent.id}`)).status).toBe(404);
    expect(await noticeKinds(member.id)).toEqual(['transfer_offered']);
  });

  test('an offer lapses once the recipient no longer has access', async () => {
    const sent = await offered();
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [member.id]);
    expect(await list(member.request)).toEqual([]);
    expect(await list(ctx.authed)).toEqual([]);
    expect((await member.request('POST', `/api/v1/transfers/${sent.id}/decline`)).status).toBe(404);
    expect((await ctx.authed('DELETE', `/api/v1/transfers/${sent.id}`)).status).toBe(404);
    expect(await noticeKinds(ctx.user.id)).toEqual([]);

    await ctx.sql.run('UPDATE vehicle_transfers SET created_at = 1 WHERE id = ?', [sent.id]);
    await shareCar(ctx, vehicleId, member, 'viewer');
    await ctx.sql.run('UPDATE vehicle_shares SET created_at = 2 WHERE shared_with_id = ?', [
      member.id,
    ]);
    expect(await list(member.request)).toEqual([]);
    const again = await offered();
    const rows = await ctx.sql.all<{ id: string; status: string }>(
      'SELECT id, status FROM vehicle_transfers ORDER BY status'
    );
    expect(rows).toEqual([
      { id: sent.id, status: 'expired' },
      { id: again.id, status: 'pending' },
    ]);
  });

  test('an offer disappears with its car', async () => {
    await offered();
    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);
    expect(await list(member.request)).toEqual([]);
    expect(await list(ctx.authed)).toEqual([]);
  });
});
