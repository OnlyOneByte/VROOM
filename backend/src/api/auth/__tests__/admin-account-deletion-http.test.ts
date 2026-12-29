import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import * as dialect from '../../../db/dialect';
import { rawAll } from '../../../db/dialect';
import type { AppHandle } from '../../../db/handle';
import { traceStatements } from '../../../db/statement-count';
import { assignServerRole, shareRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import { activityTracker } from '../../sync/activity-tracker';
import { adminScheduleGuard, scheduleDeletionByAdmin } from '../admin-deletion';
import { scheduleDeletion } from '../deletion';
import { hasLinkedCar, purgeAccount } from '../deletion-purge';
import { DEMO_USER_ID } from '../demo-account';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

interface AdminPreview {
  graceDays: number;
  dueAt: number | null;
  sharedVehicleCount: number;
  removes: Record<string, number>;
}

type ShareStatus = 'accepted' | 'pending' | 'declined' | 'revoked';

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

async function shareFrom(
  ownerId: string,
  vehicleId: string,
  member: Invitee,
  status: ShareStatus = 'accepted'
): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email, expires_at) VALUES (?, ?, ?, ?, 'editor', ?, ?, ?)",
    [
      `share-${vehicleId}-${member.id}`,
      vehicleId,
      ownerId,
      member.id,
      status,
      member.email,
      Math.floor(startMs / 1000) + 7 * 24 * 60 * 60,
    ]
  );
  if (status !== 'accepted') return;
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

async function sessionIdOf(userId: string): Promise<string> {
  const row = await ctx.sql.get<{ id: string }>('SELECT id FROM sessions WHERE user_id = ?', [
    userId,
  ]);
  return row?.id ?? '';
}

async function incomingOffer(prefix: string, expiresAt: number): Promise<Invitee> {
  const from = await createInvitee(ctx, `${prefix}-from`);
  const to = await createInvitee(ctx, `${prefix}-to`);
  await seedCar(ctx, `${prefix}-car`, from.id);
  await shareFrom(from.id, `${prefix}-car`, to);
  await ctx.sql.run(
    "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at) VALUES (?, ?, 'Camry', ?, ?, 'pending', ?)",
    [`${prefix}-offer`, `${prefix}-car`, from.id, to.id, expiresAt]
  );
  return to;
}

async function ownerSharing(prefix: string, statuses: ShareStatus[]): Promise<Invitee> {
  const owner = await createInvitee(ctx, prefix);
  for (const [i, status] of statuses.entries()) {
    const sharee = await createInvitee(ctx, `${prefix}-sharee-${i}`);
    await seedCar(ctx, `${prefix}-car-${i}`, owner.id);
    await shareFrom(owner.id, `${prefix}-car-${i}`, sharee, status);
  }
  return owner;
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

  test('leaves the acting admin’s sync and backup state alone', async () => {
    const member = await createInvitee(ctx, 'untracked');
    const marked = spyOn(activityTracker, 'markDataChanged').mockResolvedValue(undefined);
    try {
      expect((await scheduleAs(admin, member)).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(marked).not.toHaveBeenCalled();
    } finally {
      marked.mockRestore();
    }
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

  test('a hand-over offer to it that has expired does not hold it back', async () => {
    const to = await incomingOffer('expired-offer', Math.floor(startMs / 1000) - 1);

    const res = await scheduleAs(admin, to);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await dueAtOf(to.id)).not.toBeNull();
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

  test('of a turned-off account that still holds the Admin role', async () => {
    const deleter = await deleterOnly('outranked-off');
    const other = await createInvitee(ctx, 'off-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [
      Math.floor(startMs / 1000),
      other.id,
    ]);

    const res = await scheduleAs(deleter.request, other);

    expect(res.status).toBe(403);
    expect((await json<{ error: { message: string } }>(res)).error.message).toBe(
      'Only someone who can manage roles can delete this account'
    );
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

  test('while it still owns a car with a share row in any state, with has_shared_cars', async () => {
    const owner = await ownerSharing('sharing', ['accepted', 'pending', 'revoked', 'declined']);

    const res = await scheduleAs(admin, owner);
    const body = await json<{ error: { code: string; details: { count: number } } }>(res);

    expect(res.status).toBe(409);
    expect(body.error.code).toBe('has_shared_cars');
    expect(body.error.details).toEqual({ count: 4 });
    await expectNothingScheduled(owner);
  });

  for (const ended of ['revoked', 'declined', 'expired'] as const) {
    test(`when its only share was ${ended}, as the purge would refuse it`, async () => {
      const owner = await ownerSharing(`only-${ended}`, [ended === 'expired' ? 'pending' : ended]);
      if (ended === 'expired') {
        await ctx.sql.run('UPDATE vehicle_shares SET expires_at = ? WHERE owner_id = ?', [
          Math.floor(startMs / 1000) - 1,
          owner.id,
        ]);
      }
      const preview = await json<DataEnvelope<AdminPreview>>(
        await admin('GET', deletionPath(owner.id))
      );

      const res = await scheduleAs(admin, owner);

      expect(preview.data.sharedVehicleCount).toBe(1);
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe('has_shared_cars');
      expect(await hasLinkedCar(appContext().asyncDb, owner.id)).toBe(true);
      await expectNothingScheduled(owner);
    });
  }

  test('while one of its cars has a pending hand-over offer, as the purge would refuse it', async () => {
    const owner = await createInvitee(ctx, 'offering');
    const taker = await createInvitee(ctx, 'offering-taker');
    await seedCar(ctx, 'offering-car', owner.id);
    await ctx.sql.run(
      "INSERT INTO vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, expires_at) VALUES ('offering-transfer', 'offering-car', 'Camry', ?, ?, 'pending', ?)",
      [owner.id, taker.id, Math.floor(startMs / 1000) + WEEK_SECONDS]
    );

    const preview = await json<DataEnvelope<AdminPreview>>(
      await admin('GET', deletionPath(owner.id))
    );
    const res = await scheduleAs(admin, owner);

    expect(preview.data.sharedVehicleCount).toBe(1);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('has_shared_cars');
    await expectNothingScheduled(owner);
  });

  test('while a hand-over offer to it is waiting, with has_pending_hand_over', async () => {
    const to = await incomingOffer('incoming', Math.floor(startMs / 1000) + WEEK_SECONDS);

    const res = await scheduleAs(admin, to);

    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('has_pending_hand_over');
    await expectNothingScheduled(to);
  });

  test('from a session that has been signed out', async () => {
    const member = await createInvitee(ctx, 'signed-out-actor');
    await ctx.sql.run('DELETE FROM sessions WHERE user_id = ?', [ctx.user.id]);

    const res = await scheduleAs(admin, member);

    expect(res.status).toBe(401);
    await expectNothingScheduled(member);
  });

  test('when the caller’s session ended or expired before the write took its lock', async () => {
    const member = await createInvitee(ctx, 'late-session');
    const live = await sessionIdOf(ctx.user.id);
    const others = await sessionIdOf(member.id);
    const attempt = (sessionId: string) =>
      scheduleDeletionByAdmin({ id: ctx.user.id, sessionId }, member.id, member.email);

    await expect(attempt('ended-session')).rejects.toMatchObject({ statusCode: 401 });
    await expect(attempt(others)).rejects.toMatchObject({ statusCode: 401 });
    await ctx.sql.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [
      Math.floor(startMs / 1000) - 1,
      live,
    ]);
    await expect(attempt(live)).rejects.toMatchObject({ statusCode: 401 });
    await expectNothingScheduled(member);
  });

  test('when the caller’s session expires while the request waits for its locks', async () => {
    const member = await createInvitee(ctx, 'expiring-session');
    const live = await sessionIdOf(ctx.user.id);
    await ctx.sql.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [
      Math.floor(startMs / 1000) + 1,
      live,
    ]);
    const actor = { id: ctx.user.id, sessionId: live };
    const requestedAt = new Date();
    const guard = adminScheduleGuard(actor, member.id, member.email);
    const expiresWhileLocking = async (tx: AppHandle) => {
      await guard.lock(tx);
      setSystemTime(new Date(startMs + 2000));
    };

    const attempt = scheduleDeletion(
      { id: member.id, sessionId: live, actorId: actor.id },
      requestedAt,
      { ...guard, lock: expiresWhileLocking }
    );

    await expect(attempt).rejects.toMatchObject({ statusCode: 401 });
    await expectNothingScheduled(member);
  });

  test.skipIf(!ON_POSTGRES)(
    'on Postgres it takes the account money lock, then the role-managers lock, settings row and caller session, then its cars in id order and account row, and rereads the caller session after them',
    async () => {
      const member = await createInvitee(ctx, 'lock-order');
      await seedCar(ctx, 'lock-order-car', member.id);
      const keys = spyOn(dialect, 'writerLock');
      try {
        const { result, live } = await traceStatements(() => scheduleAs(admin, member));
        expect(result.status, await result.clone().text()).toBe(200);
        const begin = live.sent.indexOf('BEGIN');
        const [money, managers, cars, session] = live.sent.slice(begin + 1, begin + 5);

        expect(keys.mock.calls.slice(0, 2)).toEqual([
          [`account-currency:${member.id}`],
          ['role-managers'],
        ]);
        expect(money).toMatch(/^select pg_advisory_xact_lock/);
        expect(managers).toMatch(
          /pg_advisory_xact_lock.*from "user_preferences".* for share\), "locked_2" as \(select 1 from "sessions" where \("sessions"\."id" = \$\d+ and "sessions"\."user_id" = \$\d+\) .* for share\)/
        );
        expect(cars).not.toMatch(/"sessions"\."id" = /);
        expect(cars).toMatch(
          /^with "locked_0" as \(select 1 from "vehicles" .*order by "vehicles"\."id" for update\)/
        );
        expect(cars).toMatch(
          /select 1 from "users" where "users"\."id" = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for update\)/
        );
        expect(session).toMatch(/from "sessions" .* for share$/);
      } finally {
        keys.mockRestore();
      }
    }
  );

  test('when a new car and its share land after the check, with has_shared_cars and a count', async () => {
    const owner = await createInvitee(ctx, 'late-share');
    const sharee = await createInvitee(ctx, 'late-share-sharee');
    const actor = { id: ctx.user.id, sessionId: await sessionIdOf(ctx.user.id) };
    const requestedAt = new Date();
    const guard = adminScheduleGuard(actor, owner.id, owner.email);
    const shareLandsAfterCheck = async (tx: AppHandle) => {
      await guard.refuse(tx);
      await rawAll(
        tx,
        sql`insert into vehicles (id, user_id, make, model, year) values ('late-car', ${owner.id}, 'Toyota', 'Camry', 2022)`
      );
      await rawAll(
        tx,
        sql`insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) values ('late-share', 'late-car', ${owner.id}, ${sharee.id}, 'editor', 'accepted')`
      );
    };

    const attempt = scheduleDeletion(
      { id: owner.id, sessionId: actor.sessionId, actorId: actor.id },
      requestedAt,
      { ...guard, refuse: shareLandsAfterCheck }
    );

    await expect(attempt).rejects.toMatchObject({
      statusCode: 409,
      code: 'has_shared_cars',
      details: { count: 1 },
    });
    await expectNothingScheduled(owner);
  });

  test('when a car handed over after the check keeps only a declined share, as the purge would refuse it', async () => {
    const from = await createInvitee(ctx, 'late-hand-over-from');
    const to = await createInvitee(ctx, 'late-hand-over-to');
    const third = await createInvitee(ctx, 'late-hand-over-third');
    await seedCar(ctx, 'late-hand-over-car', from.id);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('late-member', 'late-hand-over-car', ?, ?, 'editor', 'accepted'), ('late-declined', 'late-hand-over-car', ?, ?, 'viewer', 'declined')",
      [from.id, to.id, from.id, third.id]
    );
    const actor = { id: ctx.user.id, sessionId: await sessionIdOf(ctx.user.id) };
    const guard = adminScheduleGuard(actor, to.id, to.email);
    const handOverLandsAfterCheck = async (tx: AppHandle) => {
      await guard.refuse(tx);
      await rawAll(tx, sql`update vehicles set user_id = ${to.id} where id = 'late-hand-over-car'`);
      await rawAll(tx, sql`delete from vehicle_shares where id = 'late-member'`);
      await rawAll(
        tx,
        sql`update vehicle_shares set owner_id = ${to.id} where id = 'late-declined'`
      );
    };

    const attempt = scheduleDeletion(
      { id: to.id, sessionId: actor.sessionId, actorId: actor.id },
      new Date(),
      { ...guard, refuse: handOverLandsAfterCheck }
    );

    await expect(attempt).rejects.toMatchObject({
      statusCode: 409,
      code: 'has_shared_cars',
      details: { count: 1 },
    });
    expect(await hasLinkedCar(appContext().asyncDb, to.id)).toBe(true);
    await expectNothingScheduled(to);
  });

  test('when a hand-over offer to it lands after the check, with has_pending_hand_over', async () => {
    const to = await incomingOffer('late-offer', Math.floor(startMs / 1000) + WEEK_SECONDS);
    await ctx.sql.run(
      "UPDATE vehicle_transfers SET status = 'declined' WHERE id = 'late-offer-offer'"
    );
    const actor = { id: ctx.user.id, sessionId: await sessionIdOf(ctx.user.id) };
    const guard = adminScheduleGuard(actor, to.id, to.email);
    const offerLandsAfterCheck = async (tx: AppHandle) => {
      await guard.refuse(tx);
      await rawAll(
        tx,
        sql`update vehicle_transfers set status = 'pending' where id = 'late-offer-offer'`
      );
    };

    const attempt = scheduleDeletion(
      { id: to.id, sessionId: actor.sessionId, actorId: actor.id },
      new Date(),
      { ...guard, refuse: offerLandsAfterCheck }
    );

    await expect(attempt).rejects.toMatchObject({
      statusCode: 409,
      code: 'has_pending_hand_over',
    });
    await expectNothingScheduled(to);
  });
});

describe('the admin deletion preview', () => {
  test('shows only counts: what goes and how many cars the purge would refuse as shared', async () => {
    const owner = await ownerSharing('owner', ['accepted', 'declined']);
    await seedCar(ctx, 'owner-own-car', owner.id);

    const res = await admin('GET', deletionPath(owner.id));
    const body = await json<DataEnvelope<AdminPreview>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data).toEqual({
      graceDays: 7,
      dueAt: null,
      sharedVehicleCount: 2,
      removes: { vehicles: 3, expenses: 0, photos: 0, trips: 0, insurancePolicies: 0 },
    });
  });

  test('is refused for the caller’s own account and without server.users.delete', async () => {
    const member = await createInvitee(ctx, 'peek');

    expect((await admin('GET', deletionPath(ctx.user.id))).status).toBe(409);
    expect((await member.request('GET', deletionPath(ctx.user.id))).status).toBe(403);
  });
});
