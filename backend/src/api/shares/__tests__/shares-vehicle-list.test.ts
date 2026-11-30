import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Listed = {
  id: string;
  status: string;
  level: string;
  ownerId?: string;
  sharedWithEmail: string | null;
  expiresAt: string | null;
};

const shareOf = async (userId: string) =>
  (
    (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [userId])) as {
      id: string;
    }
  ).id;

const list = (request: TestApp['authed']) =>
  request('GET', `/api/v1/shares/vehicle/${vehicleId}`);

describe("a vehicle's list of people with access", () => {
  test('shows members and open invitations to the owner and to anyone who manages access', async () => {
    const manager = await createInvitee(ctx, 'list-manager');
    await manager.acceptShare(vehicleId, 'editor');
    await ctx.authed('PUT', '/api/v1/overrides', {
      userId: manager.id,
      scope: 'vehicle',
      scopeId: vehicleId,
      permission: 'vehicle.share.manage',
      effect: 'allow',
    });
    const invited = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: 'list-pending@test.com',
      level: 'viewer',
    });
    expect(invited.status).toBe(201);

    const asOwner = (await json<DataEnvelope<Listed[]>>(await list(ctx.authed))).data;
    const asManager = (await json<DataEnvelope<Listed[]>>(await list(manager.request))).data;

    expect(asOwner.map((s) => `${s.status}:${s.level}`).sort()).toEqual([
      'accepted:editor',
      'pending:viewer',
    ]);
    expect(asManager.map((s) => s.id)).toEqual(asOwner.map((s) => s.id));
    const pending = asManager.find((s) => s.status === 'pending');
    expect(pending).toMatchObject({ sharedWithEmail: 'list-pending@test.com' });
    expect(pending?.expiresAt).toBeTruthy();
    expect(asManager.every((s) => s.ownerId === undefined)).toBe(true);
  });

  test('is refused to members who do not manage access, and leaves out ended shares', async () => {
    const editor = await createInvitee(ctx, 'list-editor');
    await editor.acceptShare(vehicleId, 'editor');
    const gone = await createInvitee(ctx, 'list-gone');
    await gone.acceptShare(vehicleId, 'viewer');
    await gone.request('POST', `/api/v1/shares/${await shareOf(gone.id)}/decline`);

    expect((await list(editor.request)).status).toBe(403);
    const rows = (await json<DataEnvelope<Listed[]>>(await list(ctx.authed))).data;
    expect(rows).toHaveLength(1);
  });

  test('a member reads whether they manage access, and which share to leave', async () => {
    const member = await createInvitee(ctx, 'list-self');
    await member.acceptShare(vehicleId, 'viewer');
    const own = { id: await shareOf(member.id) };
    const access = async () => {
      const res = await member.request('GET', `/api/v1/vehicles/${vehicleId}`);
      type Access = { sharedAccess: { managesSharing: boolean; shareId: string } };
      return (await json<DataEnvelope<Access>>(res)).data.sharedAccess;
    };

    expect(await access()).toMatchObject({ managesSharing: false, shareId: own.id });
    await ctx.authed('PUT', `/api/v1/shares/${own.id}`, { level: 'co_owner' });
    expect((await access()).managesSharing).toBe(true);
  });
});
