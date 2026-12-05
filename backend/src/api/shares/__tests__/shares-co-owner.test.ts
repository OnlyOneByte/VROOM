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
      email: 'another@test.invalid',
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
      email: 'friend@test.invalid',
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

  test('only the owner sends a co-owner invitation again', async () => {
    const invite = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: 'later@test.invalid',
      level: 'co_owner',
    });
    const { id } = (await json<DataEnvelope<{ id: string }>>(invite)).data;

    expect((await coOwner.request('POST', `/api/v1/shares/${id}/resend`)).status).toBe(403);
    expect((await ctx.authed('POST', `/api/v1/shares/${id}/resend`)).status).toBe(200);
  });

  test('changing a share level keeps a Co-owner role the owner gave separately', async () => {
    const given = await ctx.authed('POST', '/api/v1/role-assignments', {
      userId: viewer.id,
      roleId: builtInRoleId('co_owner'),
      scopeId: vehicleId,
    });
    expect(given.status).toBe(201);

    await ctx.authed('PUT', `/api/v1/shares/${await shareIdOf(viewer.id)}`, { level: 'editor' });

    const roles = (await rolesOf(viewer.id)) as { role_id: string }[];
    expect(roles.map((r) => r.role_id).sort()).toEqual(
      [builtInRoleId('co_owner'), builtInRoleId('editor')].sort()
    );
  });
});

describe("a co-owner's per-person settings", () => {
  const override = (userId: string, permission: string, effect: 'allow' | 'deny') => ({
    userId,
    scope: 'vehicle',
    scopeId: vehicleId,
    permission,
    effect,
  });

  test('cannot give the Co-owner role or the right to manage access', async () => {
    const role = await coOwner.request('POST', '/api/v1/role-assignments', {
      userId: viewer.id,
      roleId: builtInRoleId('co_owner'),
      scopeId: vehicleId,
    });
    expect(role.status).toBe(403);
    const manage = await coOwner.request(
      'PUT',
      '/api/v1/overrides',
      override(viewer.id, 'vehicle.share.manage', 'allow')
    );
    expect(manage.status).toBe(403);
    const loan = await coOwner.request(
      'PUT',
      '/api/v1/overrides',
      override(viewer.id, 'vehicle.financing.read', 'allow')
    );
    expect(loan.status).toBe(200);
  });

  test("cannot change another co-owner's access", async () => {
    const deny = await coOwner.request(
      'PUT',
      '/api/v1/overrides',
      override(otherCoOwner.id, 'vehicle.read', 'deny')
    );
    expect(deny.status).toBe(403);
    const query = `userId=${otherCoOwner.id}&scope=vehicle&scopeId=${vehicleId}&permission=vehicle.read`;
    expect((await coOwner.request('DELETE', `/api/v1/overrides?${query}`)).status).toBe(403);
    expect((await otherCoOwner.request('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);
  });

  test('protects someone the owner lets manage access like a co-owner, and nobody else', async () => {
    const manager = await createInvitee(ctx, 'share-manager');
    const editor = await createInvitee(ctx, 'share-plain-editor');
    await manager.acceptShare(vehicleId, 'editor');
    await editor.acceptShare(vehicleId, 'editor');
    const appointed = await ctx.authed(
      'PUT',
      '/api/v1/overrides',
      override(manager.id, 'vehicle.share.manage', 'allow')
    );
    expect(appointed.status).toBe(200);

    const onManager = await coOwner.request(
      'PUT',
      '/api/v1/overrides',
      override(manager.id, 'vehicle.read', 'deny')
    );
    expect(onManager.status).toBe(403);
    expect((await manager.request('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);

    const onEditor = await coOwner.request(
      'PUT',
      '/api/v1/overrides',
      override(editor.id, 'vehicle.read', 'deny')
    );
    expect(onEditor.status).toBe(200);
    expect((await editor.request('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(403);

    const managerShare = await shareIdOf(manager.id);
    const editorShare = await shareIdOf(editor.id);
    const level = (by: Invitee | null, id: string, next: string) =>
      (by ? by.request : ctx.authed)('PUT', `/api/v1/shares/${id}`, { level: next });
    expect((await level(coOwner, managerShare, 'viewer')).status).toBe(403);
    expect((await coOwner.request('DELETE', `/api/v1/shares/${managerShare}`)).status).toBe(403);
    const switchOn = await coOwner.request('PUT', `/api/v1/shares/${managerShare}/financials`, {
      show: true,
    });
    expect(switchOn.status).toBe(403);
    expect((await level(coOwner, editorShare, 'viewer')).status).toBe(200);

    expect((await level(null, managerShare, 'viewer')).status).toBe(200);
    const byOwner = await ctx.authed(
      'PUT',
      '/api/v1/overrides',
      override(manager.id, 'vehicle.read', 'deny')
    );
    expect(byOwner.status).toBe(200);
  });

  test('the owner still sets and clears them', async () => {
    const deny = await ctx.authed(
      'PUT',
      '/api/v1/overrides',
      override(otherCoOwner.id, 'vehicle.read', 'deny')
    );
    expect(deny.status).toBe(200);
    expect((await otherCoOwner.request('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(403);
  });
});
