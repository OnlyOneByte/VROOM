// createTestApp() must run before any DB-bound import: import only the harness and bun:test.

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

let ctx: TestApp;
let vehicleId: string;
let member: Invitee;
let stale: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { make: 'Mazda', model: 'CX-5', year: 2021 });
  member = await createInvitee(ctx, 'owner-car-member');
  stale = await createInvitee(ctx, 'owner-car-stale', 'Someone Else');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function makeShareOwnerStale(): Promise<void> {
  await ctx.sql.run('UPDATE vehicle_shares SET owner_id = ? WHERE vehicle_id = ?', [
    stale.id,
    vehicleId,
  ]);
}

async function invite(email: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level: 'viewer' });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

describe("the car's owner comes from the car, not the share row", () => {
  test('received shares and the shared car list name the current owner', async () => {
    await shareCar(ctx, vehicleId, member, 'viewer');
    await makeShareOwnerStale();

    const received = await member.request('GET', '/api/v1/shares/received');
    const receivedBody = await json<DataEnvelope<Array<{ sharedBy: string }>>>(received);
    expect(received.status).toBe(200);
    expect(receivedBody.data.map((s) => s.sharedBy)).toEqual([ctx.user.displayName]);

    const listed = await member.request('GET', '/api/v1/vehicles?include=shared');
    const listedBody =
      await json<DataEnvelope<Array<{ id: string; sharedAccess?: { sharedBy: string } }>>>(listed);
    expect(listed.status).toBe(200);
    const car = listedBody.data.find((v) => v.id === vehicleId);
    expect(car?.sharedAccess?.sharedBy).toBe(ctx.user.displayName);

    const one = await member.request('GET', `/api/v1/vehicles/${vehicleId}`);
    const oneBody = await json<DataEnvelope<{ sharedAccess?: { sharedBy: string } }>>(one);
    expect(one.status).toBe(200);
    expect(oneBody.data.sharedAccess?.sharedBy).toBe(ctx.user.displayName);
  });

  test("listing by owner follows the car's owner", async () => {
    await shareCar(ctx, vehicleId, member, 'viewer');
    await makeShareOwnerStale();
    const { repos } = await import('../../../app-context');

    const mine = await repos().vehicleShares.findByOwner(ctx.user.id);
    expect(mine.map((s) => s.vehicleId)).toEqual([vehicleId]);
    expect(await repos().vehicleShares.findByOwner(stale.id)).toEqual([]);
  });

  test('accepting records the grant as given by the current owner', async () => {
    const shareId = await invite(member.email);
    await makeShareOwnerStale();

    const accepted = await member.request('POST', `/api/v1/shares/${shareId}/accept`);
    expect(accepted.status).toBe(200);

    const grant = await ctx.sql.get<{ granted_by: string }>(
      'SELECT granted_by FROM role_assignments WHERE user_id = ? AND scope_id = ?',
      [member.id, vehicleId]
    );
    expect(grant?.granted_by).toBe(ctx.user.id);
  });

  test('sending an invitation again restores the copied owner', async () => {
    const shareId = await invite(member.email);
    await makeShareOwnerStale();

    const resent = await ctx.authed('POST', `/api/v1/shares/${shareId}/resend`);
    expect(resent.status).toBe(200);

    const row = await ctx.sql.get<{ owner_id: string }>(
      'SELECT owner_id FROM vehicle_shares WHERE id = ?',
      [shareId]
    );
    expect(row?.owner_id).toBe(ctx.user.id);
  });

  test("an open invitation counts for signup through the car's owner", async () => {
    await invite('newcomer@test.invalid');
    await makeShareOwnerStale();
    await ctx.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [stale.id]);
    const { appContext } = await import('../../../app-context');
    const { hasShareInvite } = await import('../../signup/store');

    expect(await hasShareInvite(appContext().asyncDb, 'newcomer@test.invalid')).toBe(true);
  });

  test("backup and replace restore keep a share on the user's own car", async () => {
    await shareCar(ctx, vehicleId, member, 'editor');
    await makeShareOwnerStale();
    const { backupService } = await import('../../sync/backup');
    const { restoreService } = await import('../../sync/restore');

    const backup = await backupService.createBackup(ctx.user.id);
    expect(backup.vehicleShares?.map((s) => s.vehicleId)).toEqual([vehicleId]);
    const elsewhere = await backupService.createBackup(stale.id);
    expect(elsewhere.vehicleShares ?? []).toEqual([]);

    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);

    const row = await ctx.sql.get<{ status: string; owner_id: string }>(
      'SELECT status, owner_id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [vehicleId, member.id]
    );
    expect(row).toEqual({ status: 'accepted', owner_id: ctx.user.id });
    const grant = await ctx.sql.get<{ granted_by: string }>(
      'SELECT granted_by FROM role_assignments WHERE user_id = ? AND scope_id = ?',
      [member.id, vehicleId]
    );
    expect(grant?.granted_by).toBe(ctx.user.id);
  });
});
