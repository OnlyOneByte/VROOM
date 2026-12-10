import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { hasShareInvite } from '../../signup/store';
import { attachPendingInvites } from '../repository';

const DAY_SECONDS = 24 * 60 * 60;

let ctx: TestApp;
let invitee: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  invitee = await createInvitee(ctx, 'expiry-invitee');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Share {
  id: string;
  level: string;
  status: string;
  expiresAt: string | null;
  expired?: boolean;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function invite(vehicleId: string, email: string, level: 'viewer' | 'editor' = 'viewer') {
  const res = await ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level });
  return { status: res.status, body: await json<DataEnvelope<Share>>(res) };
}

async function expiresAt(id: string): Promise<number | null> {
  const row = (await ctx.sql.get('SELECT expires_at FROM vehicle_shares WHERE id = ?', [id])) as {
    expires_at: number | string | null;
  };
  return row.expires_at === null ? null : Number(row.expires_at);
}

async function expire(id: string): Promise<void> {
  await ctx.sql.run('UPDATE vehicle_shares SET expires_at = ? WHERE id = ?', [
    nowSeconds() - 1,
    id,
  ]);
}

async function granted(id: string): Promise<Share | undefined> {
  const row = (await ctx.sql.get('SELECT vehicle_id FROM vehicle_shares WHERE id = ?', [id])) as {
    vehicle_id: string;
  };
  const res = await ctx.authed('GET', `/api/v1/shares/vehicle/${row.vehicle_id}`);
  const body = await json<DataEnvelope<Share[]>>(res);
  return body.data.find((share) => share.id === id);
}

describe('vehicle share invites expire', () => {
  test('a new invite lasts the invite period and is listed as not expired', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const before = nowSeconds();
    const { status, body } = await invite(vehicleId, invitee.email);

    expect(status).toBe(201);
    const expiry = await expiresAt(body.data.id);
    expect(expiry).toBeGreaterThanOrEqual(before + 7 * DAY_SECONDS);
    expect(expiry).toBeLessThanOrEqual(nowSeconds() + 7 * DAY_SECONDS);
    expect((await granted(body.data.id))?.expired).toBe(false);
  });

  test('an expired invite cannot be accepted and leaves the invitee list', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, invitee.email);
    await expire(body.data.id);

    const received = await json<DataEnvelope<Share[]>>(
      await invitee.request('GET', '/api/v1/shares/received')
    );
    expect(received.data).toEqual([]);

    const accept = await invitee.request('POST', `/api/v1/shares/${body.data.id}/accept`);
    const acceptBody = await json<{ error: { message: string } }>(accept);
    expect(accept.status).toBe(409);
    expect(acceptBody.error.message).toBe(
      'This invitation has expired. Ask the owner to send it again.'
    );
    expect((await granted(body.data.id))?.expired).toBe(true);
  });

  test('an invite that has not expired is accepted, and the share keeps no expiry', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, invitee.email);

    const accept = await invitee.request('POST', `/api/v1/shares/${body.data.id}/accept`);
    expect(accept.status).toBe(200);
    expect(await expiresAt(body.data.id)).toBeNull();
    expect((await granted(body.data.id))?.expired).toBe(false);
  });

  test('inviting the same email again after expiry renews the same invite', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const first = await invite(vehicleId, 'later@example.com', 'viewer');
    await expire(first.body.data.id);

    const again = await invite(vehicleId, 'later@example.com', 'editor');

    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(again.body.data.level).toBe('editor');
    expect(await expiresAt(first.body.data.id)).toBeGreaterThan(nowSeconds() + 6 * DAY_SECONDS);
  });

  test('an expired invite is not attached at sign-in and does not admit a sign-up', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'newcomer@example.com');
    const db = appContext().asyncDb;
    await expire(body.data.id);

    expect(await hasShareInvite(db, 'newcomer@example.com')).toBe(false);
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      'u-newcomer',
      'newcomer@example.com',
      'Newcomer',
    ]);
    await attachPendingInvites(db, 'u-newcomer', 'newcomer@example.com');
    expect(
      await ctx.sql.get('SELECT shared_with_id FROM vehicle_shares WHERE id = ?', [body.data.id])
    ).toEqual({ shared_with_id: null });
  });

  test('an invite that has not expired still admits a sign-up and is attached', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'fresh@example.com');
    const db = appContext().asyncDb;

    expect(await hasShareInvite(db, 'fresh@example.com')).toBe(true);
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      'u-fresh',
      'fresh@example.com',
      'Fresh',
    ]);
    await attachPendingInvites(db, 'u-fresh', 'fresh@example.com');
    expect(
      await ctx.sql.get('SELECT shared_with_id FROM vehicle_shares WHERE id = ?', [body.data.id])
    ).toEqual({ shared_with_id: 'u-fresh' });
  });
});

describe('POST /api/v1/shares/:id/resend', () => {
  test('the owner sends an expired invite again, and it can then be accepted', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, invitee.email);
    await expire(body.data.id);

    const resend = await ctx.authed('POST', `/api/v1/shares/${body.data.id}/resend`);
    const resendBody = await json<DataEnvelope<Share>>(resend);

    expect(resend.status).toBe(200);
    expect(resendBody.data.expired).toBe(false);
    expect(await expiresAt(body.data.id)).toBeGreaterThan(nowSeconds() + 6 * DAY_SECONDS);
    const accept = await invitee.request('POST', `/api/v1/shares/${body.data.id}/accept`);
    expect(accept.status).toBe(200);
  });

  test('only a pending invite can be sent again', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, invitee.email);
    await invitee.request('POST', `/api/v1/shares/${body.data.id}/accept`);

    const resend = await ctx.authed('POST', `/api/v1/shares/${body.data.id}/resend`);
    expect(resend.status).toBe(409);
  });

  test('someone with no access to the car gets 404 and the invite is unchanged', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { body } = await invite(vehicleId, 'someone@example.com');
    await expire(body.data.id);
    const before = await expiresAt(body.data.id);

    const resend = await invitee.request('POST', `/api/v1/shares/${body.data.id}/resend`);

    expect(resend.status).toBe(404);
    expect(await expiresAt(body.data.id)).toBe(before);
  });

  test('a viewer of the car cannot send invites again', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await invitee.acceptShare(vehicleId, 'viewer');
    const { body } = await invite(vehicleId, 'someone@example.com');
    await expire(body.data.id);
    const before = await expiresAt(body.data.id);

    const resend = await invitee.request('POST', `/api/v1/shares/${body.data.id}/resend`);

    expect(resend.status).toBe(403);
    expect(await expiresAt(body.data.id)).toBe(before);
  });
});
