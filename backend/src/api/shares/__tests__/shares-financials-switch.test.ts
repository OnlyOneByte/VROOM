import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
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

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const seesLoan = async (member: Invitee) =>
  (await member.request('GET', `/api/v1/financing/vehicles/${vehicleId}/financing`)).status === 200;

async function invite(by: RequestFn, member: Invitee, body: Record<string, unknown> = {}) {
  const res = await by('POST', '/api/v1/shares', {
    vehicleId,
    email: member.email,
    level: 'viewer',
    ...body,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json<DataEnvelope<{ id: string; showsFinancials: boolean }>>(res)).data;
}

const accept = (member: Invitee, id: string) =>
  member.request('POST', `/api/v1/shares/${id}/accept`);

const setSwitch = (by: RequestFn, id: string, show: boolean) =>
  by('PUT', `/api/v1/shares/${id}/financials`, { show });

async function granted(id: string) {
  const res = await ctx.authed('GET', '/api/v1/shares/granted');
  type Row = { id: string; showsFinancials: boolean; financialsViaRole: boolean };
  const rows = (await json<DataEnvelope<Row[]>>(res)).data;
  return rows.find((row) => row.id === id);
}

describe('the "Show loan and insurance details" switch', () => {
  test('is off by default, and an invitation with it on applies when accepted', async () => {
    const plain = await createInvitee(ctx, 'fin-plain');
    const shown = await createInvitee(ctx, 'fin-shown');
    const off = await invite(ctx.authed, plain);
    const on = await invite(ctx.authed, shown, { showFinancials: true });
    expect([off.showsFinancials, on.showsFinancials]).toEqual([false, true]);

    await accept(plain, off.id);
    await accept(shown, on.id);

    expect(await seesLoan(plain)).toBe(false);
    expect(await seesLoan(shown)).toBe(true);
    expect((await granted(on.id))?.showsFinancials).toBe(true);
    expect((await granted(off.id))?.showsFinancials).toBe(false);
  });

  test('turns on and off for someone who already has access', async () => {
    const member = await createInvitee(ctx, 'fin-member');
    const share = await invite(ctx.authed, member);
    await accept(member, share.id);

    expect((await setSwitch(ctx.authed, share.id, true)).status).toBe(200);
    expect(await seesLoan(member)).toBe(true);
    expect((await setSwitch(ctx.authed, share.id, false)).status).toBe(200);
    expect(await seesLoan(member)).toBe(false);
  });

  test('a co-owner can use it, but not undo what the owner set', async () => {
    const coOwner = await createInvitee(ctx, 'fin-co-owner');
    await coOwner.acceptShare(vehicleId, 'co_owner');
    const member = await createInvitee(ctx, 'fin-by-co-owner');
    const share = await invite(ctx.authed, member);
    await accept(member, share.id);

    expect((await setSwitch(coOwner.request, share.id, true)).status).toBe(200);
    expect(await seesLoan(member)).toBe(true);
    expect((await setSwitch(coOwner.request, share.id, false)).status).toBe(200);

    expect((await setSwitch(ctx.authed, share.id, true)).status).toBe(200);
    expect((await setSwitch(coOwner.request, share.id, false)).status).toBe(403);
    expect(await seesLoan(member)).toBe(true);
  });

  test('someone who manages access but cannot see loan details cannot turn it on', async () => {
    const manager = await createInvitee(ctx, 'fin-manager');
    await manager.acceptShare(vehicleId, 'editor');
    await ctx.authed('PUT', '/api/v1/overrides', {
      userId: manager.id,
      scope: 'vehicle',
      scopeId: vehicleId,
      permission: 'vehicle.share.manage',
      effect: 'allow',
    });
    const member = await createInvitee(ctx, 'fin-managed');
    const share = await invite(ctx.authed, member);

    expect((await setSwitch(manager.request, share.id, true)).status).toBe(403);
    const asked = await manager.request('POST', '/api/v1/shares', {
      vehicleId,
      email: 'someone-new@test.com',
      level: 'viewer',
      showFinancials: true,
    });
    expect(asked.status).toBe(403);
  });

  test('a pending invitation keeps it only while whoever set it still can', async () => {
    const coOwner = await createInvitee(ctx, 'fin-leaving');
    await coOwner.acceptShare(vehicleId, 'co_owner');
    const member = await createInvitee(ctx, 'fin-later');
    const share = await invite(coOwner.request, member, { showFinancials: true });
    const coOwnerShare = (await ctx.sql.get(
      'SELECT id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [vehicleId, coOwner.id]
    )) as { id: string };
    await ctx.authed('PUT', `/api/v1/shares/${coOwnerShare.id}`, { level: 'viewer' });

    await accept(member, share.id);

    expect(await seesLoan(member)).toBe(false);
  });

  test('reads from what the person can actually see, marking access that comes from a role', async () => {
    const member = await createInvitee(ctx, 'fin-role');
    const share = await invite(ctx.authed, member);
    await accept(member, share.id);
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name) VALUES ('custom-books', 'vehicle', 'Books')"
    );
    await ctx.sql.run(
      "INSERT INTO role_permissions (role_id, permission) VALUES ('custom-books', 'vehicle.financing.read'), ('custom-books', 'vehicle.insurance.read')"
    );
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('ra-books', ?, 'custom-books', ?)",
      [member.id, vehicleId]
    );

    const row = await ctx.authed('GET', '/api/v1/shares/granted');
    const rows = (
      await json<
        DataEnvelope<{ id: string; showsFinancials: boolean; financialsViaRole: boolean }[]>
      >(row)
    ).data;
    expect(rows.find((r) => r.id === share.id)).toMatchObject({
      showsFinancials: true,
      financialsViaRole: true,
    });

    expect((await setSwitch(ctx.authed, share.id, true)).status).toBe(200);
    expect((await granted(share.id))?.showsFinancials).toBe(true);
  });

  test('"via role" means the roles alone give both details, whatever the switch holds', async () => {
    const member = await createInvitee(ctx, 'fin-split');
    const share = await invite(ctx.authed, member, { showFinancials: true });
    await accept(member, share.id);
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name) VALUES ('custom-loan', 'vehicle', 'Loan')"
    );
    await ctx.sql.run(
      "INSERT INTO role_permissions (role_id, permission) VALUES ('custom-loan', 'vehicle.financing.read')"
    );
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('ra-loan', ?, 'custom-loan', ?)",
      [member.id, vehicleId]
    );
    type View = { showsFinancials: boolean; financialsViaRole: boolean };
    const off = async () =>
      (await json<DataEnvelope<View>>(await setSwitch(ctx.authed, share.id, false))).data;

    expect(await granted(share.id)).toMatchObject({
      showsFinancials: true,
      financialsViaRole: false,
    });
    expect(await off()).toMatchObject({ showsFinancials: false, financialsViaRole: false });

    await ctx.sql.run(
      "INSERT INTO role_permissions (role_id, permission) VALUES ('custom-loan', 'vehicle.insurance.read')"
    );
    await setSwitch(ctx.authed, share.id, true);
    expect(await granted(share.id)).toMatchObject({
      showsFinancials: true,
      financialsViaRole: true,
    });
    expect(await off()).toMatchObject({ showsFinancials: true, financialsViaRole: true });
  });

  test('a level change reports the switch as it really is', async () => {
    const member = await createInvitee(ctx, 'fin-level');
    const share = await invite(ctx.authed, member, { showFinancials: true });
    await accept(member, share.id);

    const changed = await ctx.authed('PUT', `/api/v1/shares/${share.id}`, { level: 'editor' });
    const body =
      await json<DataEnvelope<{ showsFinancials: boolean; financialsViaRole: boolean }>>(changed);
    expect(body.data).toMatchObject({ showsFinancials: true, financialsViaRole: false });
  });

  test('co-owners always see the details, and nobody switches their own', async () => {
    const coOwner = await createInvitee(ctx, 'fin-always');
    await coOwner.acceptShare(vehicleId, 'co_owner');
    const coOwnerShare = (await ctx.sql.get(
      'SELECT id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [vehicleId, coOwner.id]
    )) as { id: string };
    expect((await setSwitch(ctx.authed, coOwnerShare.id, false)).status).toBe(400);
    expect((await granted(coOwnerShare.id))?.showsFinancials).toBe(true);

    const member = await createInvitee(ctx, 'fin-self');
    await member.acceptShare(vehicleId, 'viewer');
    const own = (await ctx.sql.get(
      'SELECT id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [vehicleId, member.id]
    )) as { id: string };
    expect((await setSwitch(member.request, own.id, true)).status).toBe(403);
  });
});
