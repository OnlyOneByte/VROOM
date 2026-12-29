import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { assignServerRole, builtInRoleId, shareRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import { purgeAccount } from '../deletion-purge';
import { DEMO_USER_ID } from '../demo-account';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

interface AdminPreview {
  graceDays: number;
  dueAt: number | null;
  sharedVehicleCount: number;
  removes: Record<string, number>;
  sharedCars: {
    id: string;
    people: number;
    sharedWith: { id: string; name: string }[];
    offeredTo: string | null;
    archived: boolean;
  }[];
}

interface AuditRow {
  action: string;
  actor_user_id: string | null;
  target_id: string | null;
}

let ctx: TestApp;
let admin: RequestFn;
let startMs: number;

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  admin = ctx.authed;
  startMs = Math.floor(Date.now() / 1000) * 1000 + 400;
  setSystemTime(new Date(startMs));
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

const deletionPath = (id: string) => `/api/v1/admin/users/${id}/deletion`;
const carPath = (id: string, vehicleId: string) => `${deletionPath(id)}/cars/${vehicleId}`;

function scheduleAs(as: RequestFn, target: { id: string; email: string }, confirm = target.email) {
  return as('POST', deletionPath(target.id), { confirm });
}

async function dueAtOf(id: string): Promise<number | null> {
  const row = await ctx.sql.get<{ due: number | string | null }>(
    'SELECT deletion_due_at AS due FROM users WHERE id = ?',
    [id]
  );
  return row?.due == null ? null : Number(row.due);
}

async function sessionCount(id: string): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
    [id]
  );
  return Number(row?.n);
}

async function auditsAbout(id: string): Promise<AuditRow[]> {
  return ctx.sql.all<AuditRow>(
    'SELECT action, actor_user_id, target_id FROM audit_events WHERE target_id = ? ORDER BY occurred_at, action',
    [id]
  );
}

async function allowServer(userId: string, permission: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'server', NULL, ?, 'allow')",
    [`po-${userId}-${permission}`, userId, permission]
  );
}

async function deleterOnly(prefix: string): Promise<Invitee> {
  const deleter = await createInvitee(ctx, prefix, 'Deleter');
  await allowServer(deleter.id, 'server.users.delete');
  return deleter;
}

async function shareFrom(ownerId: string, vehicleId: string, member: Invitee): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'editor', 'accepted', ?)",
    [`share-${vehicleId}-${member.id}`, vehicleId, ownerId, member.id, member.email]
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${vehicleId}-${member.id}`, member.id, shareRoleId('editor'), vehicleId, ownerId]
  );
}

async function expectNothingScheduled(target: { id: string }, sessions = 1): Promise<void> {
  expect(await dueAtOf(target.id)).toBeNull();
  expect(await sessionCount(target.id)).toBe(sessions);
  expect(await auditsAbout(target.id)).toEqual([]);
}

async function errorCode(res: Response): Promise<string> {
  return (await json<{ error: { code: string } }>(res)).error.code;
}

describe('an admin schedules an account for deletion', () => {
  test('schedules it seven days out, signs it out everywhere and writes one admin row', async () => {
    const member = await createInvitee(ctx, 'leaving');

    const res = await scheduleAs(admin, member, `  ${member.email.toUpperCase()} `);
    const body = await json<DataEnvelope<{ id: string; requestedAt: number; dueAt: number }>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.id).toBe(member.id);
    expect(body.data.dueAt - body.data.requestedAt).toBe(WEEK_SECONDS);
    expect(await dueAtOf(member.id)).toBe(body.data.dueAt);
    expect(await sessionCount(member.id)).toBe(0);
    expect(await sessionCount(ctx.user.id)).toBe(1);
    expect(await auditsAbout(member.id)).toEqual([
      { action: 'account.deletion_scheduled', actor_user_id: ctx.user.id, target_id: member.id },
    ]);
  });

  test('the purge adds only its own row after the admin row', async () => {
    const member = await createInvitee(ctx, 'purged');
    expect((await scheduleAs(admin, member)).status).toBe(200);

    expect(await purgeAccount(member.id, new Date(startMs + 8 * DAY_MS))).toBe('purged');

    expect(await auditsAbout(member.id)).toEqual([
      { action: 'account.deletion_scheduled', actor_user_id: ctx.user.id, target_id: member.id },
      { action: 'account.deleted', actor_user_id: null, target_id: member.id },
    ]);
  });

  test('asking again keeps the first deadline and writes no second row', async () => {
    const member = await createInvitee(ctx, 'twice');
    const first = await json<DataEnvelope<{ dueAt: number }>>(await scheduleAs(admin, member));
    setSystemTime(new Date(startMs + DAY_MS));

    const again = await scheduleAs(admin, member);

    expect(again.status).toBe(200);
    expect((await json<DataEnvelope<{ dueAt: number }>>(again)).data.dueAt).toBe(first.data.dueAt);
    expect(await auditsAbout(member.id)).toHaveLength(1);
  });

  test('a caller who holds only server.users.delete can schedule it', async () => {
    const deleter = await deleterOnly('deleter');
    const member = await createInvitee(ctx, 'by-deleter');

    const res = await scheduleAs(deleter.request, member);

    expect(res.status).toBe(200);
    expect(await auditsAbout(member.id)).toEqual([
      { action: 'account.deletion_scheduled', actor_user_id: deleter.id, target_id: member.id },
    ]);
  });
});

describe('the server refuses an admin deletion and schedules nothing', () => {
  test('of the admin’s own account', async () => {
    const res = await scheduleAs(admin, ctx.user);

    expect(res.status).toBe(409);
    await expectNothingScheduled(ctx.user);
  });

  test('of an account that outranks the caller', async () => {
    const deleter = await deleterOnly('outranked');
    const other = await createInvitee(ctx, 'other-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');

    const res = await scheduleAs(deleter.request, other);

    expect(res.status).toBe(403);
    await expectNothingScheduled(other);
  });

  test('of the last full admin', async () => {
    const manager = await deleterOnly('manager');
    await allowServer(manager.id, 'server.roles.manage');

    const res = await scheduleAs(manager.request, ctx.user);

    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('LAST_ADMIN');
    await expectNothingScheduled(ctx.user);
  });

  test('when the typed email names another account', async () => {
    const member = await createInvitee(ctx, 'confirmed');
    const bystander = await createInvitee(ctx, 'bystander');

    const res = await scheduleAs(admin, member, bystander.email);

    expect(res.status).toBe(400);
    await expectNothingScheduled(member);
    await expectNothingScheduled(bystander);
  });

  test('from a member without server.users.delete', async () => {
    const member = await createInvitee(ctx, 'plain');
    const target = await createInvitee(ctx, 'plain-target');

    const res = await scheduleAs(member.request, target);

    expect(res.status).toBe(403);
    await expectNothingScheduled(target);
  });

  test('from a caller with server.users.manage only', async () => {
    const manager = await createInvitee(ctx, 'manage-only');
    await allowServer(manager.id, 'server.users.manage');
    const target = await createInvitee(ctx, 'manage-target');

    const res = await scheduleAs(manager.request, target);

    expect(res.status).toBe(403);
    await expectNothingScheduled(target);
  });

  test('of the demo garage or an unknown account', async () => {
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      DEMO_USER_ID,
      'demo@example.com',
      'Demo',
    ]);

    expect((await scheduleAs(admin, { id: DEMO_USER_ID, email: 'demo@example.com' })).status).toBe(
      404
    );
    expect((await scheduleAs(admin, { id: 'nobody', email: 'nobody@example.com' })).status).toBe(
      404
    );
    expect(await dueAtOf(DEMO_USER_ID)).toBeNull();
  });
});

describe('the admin deletion preview', () => {
  test('counts what goes and names only the people each shared car is shared with', async () => {
    const owner = await createInvitee(ctx, 'owner');
    const sharee = await createInvitee(ctx, 'sharee', 'Ana');
    await seedCar(ctx, 'owner-car', owner.id);
    await seedCar(ctx, 'owner-shared', owner.id);
    await shareFrom(owner.id, 'owner-shared', sharee);

    const res = await admin('GET', deletionPath(owner.id));
    const body = await json<DataEnvelope<AdminPreview>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data).toEqual({
      graceDays: 7,
      dueAt: null,
      sharedVehicleCount: 1,
      removes: { vehicles: 2, expenses: 0, photos: 0, trips: 0, insurancePolicies: 0 },
      sharedCars: [
        {
          id: 'owner-shared',
          people: 1,
          sharedWith: [{ id: sharee.id, name: 'Ana' }],
          offeredTo: null,
          archived: false,
        },
      ],
    });
  });

  test('is refused for the caller’s own account and without server.users.delete', async () => {
    const member = await createInvitee(ctx, 'peek');

    expect((await admin('GET', deletionPath(ctx.user.id))).status).toBe(409);
    expect((await member.request('GET', deletionPath(ctx.user.id))).status).toBe(403);
  });
});

describe('shared cars before an admin deletion', () => {
  test('a shared car blocks scheduling, and the refusal names no car', async () => {
    const owner = await createInvitee(ctx, 'blocked');
    const sharee = await createInvitee(ctx, 'blocked-sharee');
    await seedCar(ctx, 'blocked-car', owner.id);
    await shareFrom(owner.id, 'blocked-car', sharee);

    const res = await scheduleAs(admin, owner);
    const body = await json<{ error: { code: string; details: { vehicles: object[] } } }>(res);

    expect(res.status).toBe(409);
    expect(body.error.code).toBe('SHARED_VEHICLES');
    expect(body.error.details.vehicles).toEqual([{ id: 'blocked-car', people: 1 }]);
    expect(await dueAtOf(owner.id)).toBeNull();
  });

  test('handing a car over offers it to the sharee, and once accepted the deletion goes ahead', async () => {
    const owner = await createInvitee(ctx, 'handing');
    const sharee = await createInvitee(ctx, 'taker', 'Ben');
    await seedCar(ctx, 'handed-car', owner.id);
    await shareFrom(owner.id, 'handed-car', sharee);

    const offered = await admin('POST', `${carPath(owner.id, 'handed-car')}/hand-over`, {
      toUserId: sharee.id,
    });
    expect(offered.status, await offered.clone().text()).toBe(200);
    const transfer = await ctx.sql.get<{ id: string; from_user_id: string }>(
      "SELECT id, from_user_id FROM vehicle_transfers WHERE vehicle_id = 'handed-car' AND to_user_id = ? AND status = 'pending'",
      [sharee.id]
    );
    expect(transfer?.from_user_id).toBe(owner.id);
    const preview = await json<DataEnvelope<AdminPreview>>(
      await admin('GET', deletionPath(owner.id))
    );
    expect(preview.data.sharedCars[0]?.offeredTo).toBe('Ben');
    expect((await scheduleAs(admin, owner)).status).toBe(409);

    const accepted = await sharee.request('POST', `/api/v1/transfers/${transfer?.id}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    setSystemTime(new Date(startMs + 1000));

    expect((await scheduleAs(admin, owner)).status).toBe(200);
    expect((await auditsAbout(owner.id)).map((row) => [row.action, row.actor_user_id])).toEqual([
      ['account.shared_car_offered', ctx.user.id],
      ['account.deletion_scheduled', ctx.user.id],
    ]);
  });

  test('deleting a shared car removes it, and then the deletion goes ahead', async () => {
    const owner = await createInvitee(ctx, 'deleting');
    const sharee = await createInvitee(ctx, 'loser');
    await seedCar(ctx, 'doomed-car', owner.id);
    await shareFrom(owner.id, 'doomed-car', sharee);

    const res = await admin('DELETE', carPath(owner.id, 'doomed-car'));

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await ctx.sql.get("SELECT id FROM vehicles WHERE id = 'doomed-car'")).toBeFalsy();
    setSystemTime(new Date(startMs + 1000));
    expect((await scheduleAs(admin, owner)).status).toBe(200);
    expect((await auditsAbout(owner.id)).map((row) => [row.action, row.actor_user_id])).toEqual([
      ['account.shared_car_deleted', ctx.user.id],
      ['account.deletion_scheduled', ctx.user.id],
    ]);
  });

  test('the car routes touch only the account’s own shared cars', async () => {
    const owner = await createInvitee(ctx, 'scoped');
    const sharee = await createInvitee(ctx, 'scoped-sharee');
    await seedCar(ctx, 'unshared-car', owner.id);
    await seedCar(ctx, 'someone-elses', sharee.id);
    await shareFrom(sharee.id, 'someone-elses', owner);

    expect((await admin('DELETE', carPath(owner.id, 'unshared-car'))).status).toBe(404);
    expect((await admin('DELETE', carPath(owner.id, 'someone-elses'))).status).toBe(404);
    const handOver = await admin('POST', `${carPath(owner.id, 'someone-elses')}/hand-over`, {
      toUserId: owner.id,
    });
    expect(handOver.status).toBe(404);
    const cars = await ctx.sql.all<{ id: string }>(
      "SELECT id FROM vehicles WHERE id IN ('unshared-car', 'someone-elses') ORDER BY id"
    );
    expect(cars.map((car) => car.id)).toEqual(['someone-elses', 'unshared-car']);
    expect(await auditsAbout(owner.id)).toEqual([]);
  });

  test('the car routes refuse an outranking account', async () => {
    const deleter = await deleterOnly('car-deleter');
    const other = await createInvitee(ctx, 'car-admin');
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES (?, ?, ?, NULL)',
      [`ra-admin-${other.id}`, other.id, builtInRoleId('admin')]
    );
    const sharee = await createInvitee(ctx, 'car-sharee');
    await seedCar(ctx, 'admin-car', other.id);
    await shareFrom(other.id, 'admin-car', sharee);

    expect((await deleter.request('DELETE', carPath(other.id, 'admin-car'))).status).toBe(403);
    expect(await ctx.sql.get("SELECT id FROM vehicles WHERE id = 'admin-car'")).toBeTruthy();
  });
});
