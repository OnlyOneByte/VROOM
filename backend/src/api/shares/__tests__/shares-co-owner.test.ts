import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { builtInRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;
let coOwner: Invitee;
let otherCoOwner: Invitee;
let viewer: Invitee;

const shareIdOf = async (userId: string): Promise<string> =>
  (
    (await ctx.sql.get(
      'SELECT id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [vehicleId, userId]
    )) as { id: string }
  ).id;

const rolesOf = (userId: string) =>
  ctx.sql.all('SELECT role_id FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
    userId,
    vehicleId,
  ]);

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
  coOwner = await createInvitee(ctx, 'share-co-owner');
  otherCoOwner = await createInvitee(ctx, 'share-co-owner-2');
  viewer = await createInvitee(ctx, 'share-viewer');
  await coOwner.acceptShare(vehicleId, 'co_owner');
  await otherCoOwner.acceptShare(vehicleId, 'co_owner');
  await viewer.acceptShare(vehicleId, 'viewer');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

describe('the co-owner share level', () => {
  test('accepting it gives the built-in Co-owner role, and a level change replaces it', async () => {
    expect(await rolesOf(coOwner.id)).toEqual([{ role_id: builtInRoleId('co_owner') }]);

    const changed = await ctx.authed('PUT', `/api/v1/shares/${await shareIdOf(coOwner.id)}`, {
      level: 'viewer',
    });
    expect(changed.status).toBe(200);
    expect(await rolesOf(coOwner.id)).toEqual([{ role_id: builtInRoleId('viewer') }]);
  });

  test('only the owner adds, changes or removes a co-owner', async () => {
    const invite = await coOwner.request('POST', '/api/v1/shares', {
      vehicleId,
      email: 'another@test.com',
      level: 'co_owner',
    });
    expect(invite.status).toBe(403);

    const promote = await coOwner.request('PUT', `/api/v1/shares/${await shareIdOf(viewer.id)}`, {
      level: 'co_owner',
    });
    expect(promote.status).toBe(403);

    const demote = await coOwner.request(
      'PUT',
      `/api/v1/shares/${await shareIdOf(otherCoOwner.id)}`,
      { level: 'viewer' }
    );
    expect(demote.status).toBe(403);

    const remove = await coOwner.request(
      'DELETE',
      `/api/v1/shares/${await shareIdOf(otherCoOwner.id)}`
    );
    expect(remove.status).toBe(403);
    expect(await rolesOf(otherCoOwner.id)).toEqual([{ role_id: builtInRoleId('co_owner') }]);
  });

  test('a co-owner still invites and removes viewers and editors', async () => {
    const invite = await coOwner.request('POST', '/api/v1/shares', {
      vehicleId,
      email: 'friend@test.com',
      level: 'editor',
    });
    expect(invite.status).toBe(201);
    const created = await json<DataEnvelope<{ id: string }>>(invite);
    expect(created.data.id).toBeTruthy();

    const remove = await coOwner.request('DELETE', `/api/v1/shares/${await shareIdOf(viewer.id)}`);
    expect(remove.status).toBe(200);
    expect(await rolesOf(viewer.id)).toEqual([]);
  });

  test('a co-owner can neither delete the car nor change their own access', async () => {
    expect((await coOwner.request('DELETE', `/api/v1/vehicles/${vehicleId}`)).status).toBe(403);
    const own = await coOwner.request('PUT', `/api/v1/shares/${await shareIdOf(coOwner.id)}`, {
      level: 'viewer',
    });
    expect(own.status).toBe(403);
  });
});
