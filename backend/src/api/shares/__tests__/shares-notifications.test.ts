import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { setPushSenderForTest, settlePushDeliveries } from '../../push/push-service';

type Listed = {
  id: string;
  kind: string;
  vehicleId: string;
  isRead: boolean;
  title: string;
  body: string;
  url: string | null;
};

let ctx: TestApp;
let vehicleId: string;
let pushes: { userId: string; title: string; body: string; url?: string }[];
let subscriptionOwners: Map<string, string>;

async function subscribe(userId: string) {
  await repos().pushSubscriptions.upsertByEndpoint(userId, {
    endpoint: `ep-${userId}`,
    p256dh: 'k',
    auth: 'a',
  });
  subscriptionOwners.set(`ep-${userId}`, userId);
}

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
  pushes = [];
  subscriptionOwners = new Map();
  await subscribe(ctx.user.id);
  setPushSenderForTest({
    async send(sub, payload) {
      pushes.push({ userId: subscriptionOwners.get(sub.endpoint) ?? '?', ...payload });
      return { kind: 'ok' };
    },
  });
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await settlePushDeliveries();
  setPushSenderForTest(null);
  await allowNotificationInserts();
  ctx.close();
});

async function listFor(request: RequestFn): Promise<Listed[]> {
  const res = await request('GET', '/api/v1/shares/notifications');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Listed[]>>(res)).data;
}

async function invitee(name: string): Promise<Invitee> {
  const person = await createInvitee(ctx, `note-${name.toLowerCase()}`, name);
  await subscribe(person.id);
  return person;
}

async function refuseNotificationInserts() {
  if (ACTIVE_DIALECT === 'pg') {
    await ctx.sql.run(
      "CREATE OR REPLACE FUNCTION refuse_notes() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql"
    );
    await ctx.sql.run(
      'CREATE TRIGGER refuse_notes BEFORE INSERT ON share_notifications FOR EACH ROW EXECUTE FUNCTION refuse_notes()'
    );
    return;
  }
  await ctx.sql.run(
    "CREATE TRIGGER refuse_notes BEFORE INSERT ON share_notifications BEGIN SELECT RAISE(ABORT, 'refused'); END"
  );
}

async function allowNotificationInserts() {
  if (ACTIVE_DIALECT === 'pg') {
    await ctx.sql.run('DROP TRIGGER IF EXISTS refuse_notes ON share_notifications');
    await ctx.sql.run('DROP FUNCTION IF EXISTS refuse_notes()');
    return;
  }
  await ctx.sql.run('DROP TRIGGER IF EXISTS refuse_notes');
}

async function shareIdOf(userId: string): Promise<string> {
  const row = (await ctx.sql.get(
    "SELECT id FROM vehicle_shares WHERE shared_with_id = ? AND status = 'accepted'",
    [userId]
  )) as { id: string };
  return row.id;
}

describe('sharing notifications', () => {
  test('an invited person and the owner each hear about an invitation and its acceptance', async () => {
    const nina = await invitee('Nina');
    const invite = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: nina.email,
      level: 'editor',
    });
    expect(invite.status).toBe(201);
    await settlePushDeliveries();

    const forNina = await listFor(nina.request);
    expect(forNina.map((n) => n.kind)).toEqual(['invited']);
    expect(forNina[0]).toMatchObject({
      isRead: false,
      body: 'Test User invited you to share 2022 Toyota Camry',
      url: '/dashboard',
    });
    expect(pushes.filter((p) => p.userId === nina.id).map((p) => p.body)).toEqual([
      'Test User invited you to share 2022 Toyota Camry',
    ]);

    const shareId = (await json<DataEnvelope<{ id: string }>>(invite)).data.id;
    expect((await nina.request('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
    await settlePushDeliveries();

    const forOwner = await listFor(ctx.authed);
    expect(forOwner.map((n) => [n.kind, n.body, n.url])).toEqual([
      ['accepted', 'Nina now has access to 2022 Toyota Camry', `/vehicles/${vehicleId}?tab=people`],
    ]);
    expect(pushes.filter((p) => p.userId === ctx.user.id).map((p) => p.title)).toEqual([
      'Invitation accepted',
    ]);
  });

  test('a member hears when their role changes and when they are removed, and only then', async () => {
    const omar = await invitee('Omar');
    await omar.acceptShare(vehicleId, 'viewer');
    const shareId = await shareIdOf(omar.id);

    expect((await ctx.authed('PUT', `/api/v1/shares/${shareId}`, { level: 'viewer' })).status).toBe(
      200
    );
    expect((await ctx.authed('PUT', `/api/v1/shares/${shareId}`, { level: 'editor' })).status).toBe(
      200
    );
    expect((await ctx.authed('DELETE', `/api/v1/shares/${shareId}`)).status).toBe(200);
    await settlePushDeliveries();

    const forOmar = await listFor(omar.request);
    expect(forOmar.map((n) => `${n.kind}: ${n.body}`).sort()).toEqual([
      'invited: Test User invited you to share 2022 Toyota Camry',
      'removed: You no longer have access to 2022 Toyota Camry',
      'role_changed: You are now Editor on 2022 Toyota Camry',
    ]);
    expect(forOmar.find((n) => n.kind === 'removed')?.url).toBeNull();
    expect(
      pushes
        .filter((p) => p.userId === omar.id)
        .map((p) => p.title)
        .sort()
    ).toEqual(['Access removed', 'New invitation', 'Your access changed']);
  });

  test('people only see and mark their own notifications', async () => {
    const pia = await invitee('Pia');
    const quinn = await invitee('Quinn');
    await pia.acceptShare(vehicleId, 'viewer');
    const otherCar = await seedVehicle(ctx, { nickname: 'Van' });
    await ctx.authed('POST', '/api/v1/shares', {
      vehicleId: otherCar,
      email: pia.email,
      level: 'viewer',
    });
    const [ownerNote] = await listFor(ctx.authed);
    const piaNote = (await listFor(pia.request)).find((n) => n.vehicleId === otherCar);
    const piaRead = async () =>
      (await listFor(pia.request)).find((n) => n.id === piaNote?.id)?.isRead;
    expect(piaNote?.isRead).toBe(false);
    expect(await listFor(quinn.request)).toEqual([]);

    const foreign = await quinn.request('PUT', `/api/v1/shares/notifications/${piaNote?.id}/read`);
    expect(foreign.status).toBe(404);
    expect(await piaRead()).toBe(false);

    const own = await pia.request('PUT', `/api/v1/shares/notifications/${piaNote?.id}/read`);
    expect(own.status).toBe(200);
    expect(await piaRead()).toBe(true);

    expect((await quinn.request('PUT', '/api/v1/shares/notifications/read')).status).toBe(200);
    expect((await listFor(ctx.authed)).find((n) => n.id === ownerNote?.id)?.isRead).toBe(false);
    expect((await ctx.authed('PUT', '/api/v1/shares/notifications/read')).status).toBe(200);
    expect((await listFor(ctx.authed)).every((n) => n.isRead)).toBe(true);
  });

  test("once a member's account is gone, the owner's update no longer names them", async () => {
    const rosa = await invitee('Rosa');
    await rosa.acceptShare(vehicleId, 'viewer');
    expect((await listFor(ctx.authed)).map((n) => n.body)).toEqual([
      'Rosa now has access to 2022 Toyota Camry',
    ]);

    await ctx.sql.run('DELETE FROM users WHERE id = ?', [rosa.id]);

    const listed = await listFor(ctx.authed);
    expect(listed.map((n) => n.body)).toEqual(['Someone now has access to 2022 Toyota Camry']);
    expect(JSON.stringify(listed)).not.toContain(rosa.id);
  });

  test('an invitation whose notification cannot be saved is not created, so trying again works', async () => {
    const sam = await invitee('Sam');
    await refuseNotificationInserts();
    const body = { vehicleId, email: sam.email, level: 'viewer' };
    expect((await ctx.authed('POST', '/api/v1/shares', body)).status).toBe(500);
    const open = (await ctx.sql.get(
      'SELECT COUNT(*) AS n FROM vehicle_shares WHERE shared_with_id = ?',
      [sam.id]
    )) as { n: number };
    expect(Number(open.n)).toBe(0);

    await allowNotificationInserts();
    expect((await ctx.authed('POST', '/api/v1/shares', body)).status).toBe(201);
    expect((await listFor(sam.request)).map((n) => n.kind)).toEqual(['invited']);
  });

  test('sending an invitation again saves its notification with the renewal, or neither', async () => {
    const tess = await invitee('Tess');
    const invite = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: tess.email,
      level: 'viewer',
    });
    const shareId = (await json<DataEnvelope<{ id: string }>>(invite)).data.id;
    const expiry = async () =>
      (
        (await ctx.sql.get('SELECT expires_at AS e FROM vehicle_shares WHERE id = ?', [
          shareId,
        ])) as { e: number }
      ).e;
    await ctx.sql.run('UPDATE vehicle_shares SET expires_at = 1 WHERE id = ?', [shareId]);

    await refuseNotificationInserts();
    expect((await ctx.authed('POST', `/api/v1/shares/${shareId}/resend`)).status).toBe(500);
    expect(Number(await expiry())).toBe(1);

    await allowNotificationInserts();
    expect((await ctx.authed('POST', `/api/v1/shares/${shareId}/resend`)).status).toBe(200);
    expect(Number(await expiry())).toBeGreaterThan(1);
    expect((await listFor(tess.request)).map((n) => n.kind)).toEqual(['invited', 'invited']);
  });

  test('answering an invitation marks its updates as read, whichever way', async () => {
    const otherCar = await seedVehicle(ctx, { nickname: 'Van' });
    const uma = await invitee('Uma');
    const ids: string[] = [];
    for (const car of [vehicleId, otherCar]) {
      const res = await ctx.authed('POST', '/api/v1/shares', {
        vehicleId: car,
        email: uma.email,
        level: 'viewer',
      });
      ids.push((await json<DataEnvelope<{ id: string }>>(res)).data.id);
    }
    expect((await listFor(uma.request)).filter((n) => !n.isRead)).toHaveLength(2);

    expect((await uma.request('POST', `/api/v1/shares/${ids[0]}/accept`)).status).toBe(200);
    expect((await uma.request('POST', `/api/v1/shares/${ids[1]}/decline`)).status).toBe(200);

    expect((await listFor(uma.request)).map((n) => [n.kind, n.isRead])).toEqual([
      ['invited', true],
      ['invited', true],
    ]);
  });

  test('an invitation to an email with no account yet notifies nobody', async () => {
    const invite = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: 'not-yet-signed-up@test.invalid',
      level: 'viewer',
    });
    expect(invite.status).toBe(201);
    await settlePushDeliveries();
    const rows = (await ctx.sql.get('SELECT COUNT(*) AS n FROM share_notifications')) as {
      n: number;
    };
    expect(Number(rows.n)).toBe(0);
    expect(pushes).toEqual([]);
  });
});
