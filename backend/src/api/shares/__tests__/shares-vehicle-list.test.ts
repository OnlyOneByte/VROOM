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
import { type PackedRules, rulesAllow } from '../../../test-helpers/vehicle-rules';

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
  photoBytes?: number;
  managesAccess?: boolean;
};

const shareOf = async (userId: string) =>
  (
    (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [userId])) as {
      id: string;
    }
  ).id;

const list = (request: TestApp['authed']) => request('GET', `/api/v1/shares/vehicle/${vehicleId}`);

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
      email: 'list-pending@test.invalid',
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
    expect(pending).toMatchObject({ sharedWithEmail: 'list-pending@test.invalid' });
    expect(pending?.expiresAt).toBeTruthy();
    expect(asManager.every((s) => s.ownerId === undefined)).toBe(true);
    expect(asOwner.find((s) => s.status === 'accepted')).toMatchObject({
      photoBytes: 0,
      managesAccess: true,
    });
    expect(asManager.some((s) => 'photoBytes' in s)).toBe(false);
  });

  test('is refused to members who do not manage access, and leaves out ended shares', async () => {
    const editor = await createInvitee(ctx, 'list-editor');
    await editor.acceptShare(vehicleId, 'editor');
    const left = await createInvitee(ctx, 'list-left');
    await left.acceptShare(vehicleId, 'viewer');
    const leftShare = await shareOf(left.id);
    await left.request('POST', `/api/v1/shares/${leftShare}/decline`);
    const removed = await createInvitee(ctx, 'list-removed');
    await removed.acceptShare(vehicleId, 'viewer');
    const removedShare = await shareOf(removed.id);
    await ctx.authed('DELETE', `/api/v1/shares/${removedShare}`);

    expect((await list(editor.request)).status).toBe(403);
    const rows = (await json<DataEnvelope<Listed[]>>(await list(ctx.authed))).data;
    expect(rows.map((r) => r.id)).toEqual([await shareOf(editor.id)]);
  });

  test('the vehicle says whether the caller manages access, and which share a member leaves', async () => {
    const member = await createInvitee(ctx, 'list-self');
    await member.acceptShare(vehicleId, 'viewer');
    const own = { id: await shareOf(member.id) };
    type Car = { rules: PackedRules; sharedAccess?: { shareId: string } };
    const car = async (request: TestApp['authed']) =>
      (await json<DataEnvelope<Car>>(await request('GET', `/api/v1/vehicles/${vehicleId}`))).data;
    const manages = (view: Car) => rulesAllow(view.rules, 'vehicle.share.manage');

    expect(manages(await car(ctx.authed))).toBe(true);
    const asMember = await car(member.request);
    expect(manages(asMember)).toBe(false);
    expect(asMember.sharedAccess).toMatchObject({ shareId: own.id });
    await ctx.authed('PUT', `/api/v1/shares/${own.id}`, { level: 'co_owner' });
    expect(manages(await car(member.request))).toBe(true);
  });
});
