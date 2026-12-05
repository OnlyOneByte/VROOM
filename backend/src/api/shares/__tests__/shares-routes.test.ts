import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let asInvitee: RequestFn;
let bId: string;
let bEmail: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const b = await createInvitee(ctx, 'share-invitee', 'Invitee B');
  bId = b.id;
  bEmail = b.email;
  asInvitee = b.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Share {
  id: string;
  vehicleId: string;
  ownerId: string;
  sharedWithId: string;
  level: string;
  status: string;
  vehicleName?: string;
  sharedBy?: string;
}

async function invite(
  vehicleId: string,
  email: string,
  level: 'viewer' | 'editor'
): Promise<Response> {
  return ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level });
}

describe('POST /api/v1/shares: owner invites an existing user', () => {
  test('owner invites user B as viewer → 201 pending share', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const res = await invite(vehicleId, bEmail, 'viewer');
    const body = await json<DataEnvelope<Share>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.data.sharedWithId).toBeNull();
    expect(
      await ctx.sql.get('SELECT shared_with_id FROM vehicle_shares WHERE id = ?', [body.data.id])
    ).toEqual({ shared_with_id: bId });
    expect(body.data.ownerId).toBe(ctx.user.id);
    expect(body.data.level).toBe('viewer');
    expect(body.data.status).toBe('pending');
  });

  test('inviting an unknown email → 201 pending invite, like any other email', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const res = await invite(vehicleId, 'nobody@nowhere.invalid', 'viewer');
    expect(res.status).toBe(201);
  });

  test('self-invite is rejected with a client error', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const res = await invite(vehicleId, ctx.user.email, 'editor');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test('a duplicate active share is rejected with 409', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    expect((await invite(vehicleId, bEmail, 'viewer')).status).toBe(201);
    const dup = await invite(vehicleId, bEmail, 'editor');
    expect(dup.status).toBe(409);
  });

  test('inviting on a vehicle the user does not own returns 404', async () => {
    const res = await invite('no-such-vehicle', bEmail, 'viewer');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/shares/vehicle/:id', () => {
  test("lists only that car's shares", async () => {
    const v1 = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const v2 = await seedVehicle(ctx, { make: 'Toyota', model: 'Corolla', year: 2020 });
    await invite(v1, bEmail, 'viewer');
    await invite(v2, bEmail, 'editor');

    for (const [vehicleId, level] of [
      [v1, 'viewer'],
      [v2, 'editor'],
    ]) {
      const res = await ctx.authed('GET', `/api/v1/shares/vehicle/${vehicleId}`);
      const body = await json<DataEnvelope<Share[]>>(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.data.map((s) => [s.vehicleId, s.level, s.ownerId])).toEqual([
        [vehicleId, level, ctx.user.id],
      ]);
    }
  });
});

describe('PUT and DELETE /api/v1/shares/:id', () => {
  test('owner changes a share level viewer → editor', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));
    const res = await ctx.authed('PUT', `/api/v1/shares/${created.data.id}`, { level: 'editor' });
    const body = await json<DataEnvelope<Share>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.level).toBe('editor');
  });

  test('owner revokes a share → 200, and the user can be re-invited (slot freed)', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));

    const del = await ctx.authed('DELETE', `/api/v1/shares/${created.data.id}`);
    expect(del.status).toBe(200);

    const reinvite = await invite(vehicleId, bEmail, 'editor');
    expect(reinvite.status).toBe(201);
  });

  test('PUT on a revoked share → 409 and the level is unchanged', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));
    await ctx.authed('DELETE', `/api/v1/shares/${created.data.id}`);

    const res = await ctx.authed('PUT', `/api/v1/shares/${created.data.id}`, { level: 'editor' });

    expect(res.status).toBe(409);
    expect(
      await ctx.sql.get('SELECT level FROM vehicle_shares WHERE id = ?', [created.data.id])
    ).toEqual({ level: 'viewer' });
  });

  test('PUT/DELETE on a nonexistent share → 404', async () => {
    expect((await ctx.authed('PUT', '/api/v1/shares/nope', { level: 'viewer' })).status).toBe(404);
    expect((await ctx.authed('DELETE', '/api/v1/shares/nope')).status).toBe(404);
  });
});

describe('invitee side: received, accept, decline', () => {
  test('invitee sees a pending invite in /received, accepts it → accepted', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));

    const recv = await json<DataEnvelope<Share[]>>(
      await asInvitee('GET', '/api/v1/shares/received')
    );
    expect(recv.data.length).toBe(1);
    expect(recv.data[0].id).toBe(created.data.id);
    expect(recv.data[0].status).toBe('pending');

    const acc = await asInvitee('POST', `/api/v1/shares/${created.data.id}/accept`);
    const accBody = await json<DataEnvelope<Share>>(acc);
    expect(acc.status, JSON.stringify(accBody)).toBe(200);
    expect(accBody.data.status).toBe('accepted');
  });

  test('a pending /received row includes vehicleName and sharedBy', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await invite(vehicleId, bEmail, 'viewer');

    const recv = await json<DataEnvelope<Share[]>>(
      await asInvitee('GET', '/api/v1/shares/received')
    );
    expect(recv.data.length).toBe(1);
    const row = recv.data[0];
    expect(row.status).toBe('pending');
    expect(row.vehicleName).toBe('2021 Honda Civic');
    expect(row.sharedBy).toBe(ctx.user.displayName);
  });

  test('a vehicle nickname is used as vehicleName when present', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Honda',
      model: 'Civic',
      year: 2021,
      nickname: 'Daily Driver',
    });
    await invite(vehicleId, bEmail, 'editor');

    const recv = await json<DataEnvelope<Share[]>>(
      await asInvitee('GET', '/api/v1/shares/received')
    );
    expect(recv.data[0].vehicleName).toBe('Daily Driver');
  });

  test('invitee declines a pending invite → declined, and slot frees for re-invite', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));

    const dec = await asInvitee('POST', `/api/v1/shares/${created.data.id}/decline`);
    expect(dec.status).toBe(200);

    expect((await invite(vehicleId, bEmail, 'editor')).status).toBe(201);
  });

  test('invitee self-removes an ACCEPTED share via decline', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'editor'));
    expect((await asInvitee('POST', `/api/v1/shares/${created.data.id}/accept`)).status).toBe(200);

    const dec = await asInvitee('POST', `/api/v1/shares/${created.data.id}/decline`);
    expect(dec.status).toBe(200);
    const recv = await json<DataEnvelope<Share[]>>(
      await asInvitee('GET', '/api/v1/shares/received')
    );
    expect(recv.data.length).toBe(0);
  });

  test('accepting a non-pending (already declined) share → 409', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const created = await json<DataEnvelope<Share>>(await invite(vehicleId, bEmail, 'viewer'));
    expect((await asInvitee('POST', `/api/v1/shares/${created.data.id}/decline`)).status).toBe(200);
    expect((await asInvitee('POST', `/api/v1/shares/${created.data.id}/accept`)).status).toBe(409);
  });

  test('accept/decline on a nonexistent share → 404', async () => {
    expect((await asInvitee('POST', '/api/v1/shares/nope/accept')).status).toBe(404);
    expect((await asInvitee('POST', '/api/v1/shares/nope/decline')).status).toBe(404);
  });
});
