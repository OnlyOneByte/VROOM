import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar } from '../../../test-helpers/members';
import { purgeDueAccountDeletions } from '../../auth/deletion';

const CONFIRM = { confirm: 'DELETE' };
const TARGET_CAR = 'admin-deletion-car';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

interface Preview {
  sharedVehicles: { id: string }[];
  purgeAt: number | null;
  removes: Record<string, number>;
}

let ctx: TestApp;
let target: Invitee;
let startMs: number;

beforeEach(async () => {
  ctx = await createTestApp();
  startMs = Math.floor(Date.now() / 1000) * 1000;
  setSystemTime(new Date(startMs));
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  target = await createInvitee(ctx, 'admin-deletion-target');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

const path = (id = target.id) => `/api/v1/auth/deletion/accounts/${id}`;

async function audits(id = target.id) {
  return ctx.sql.all<{ action: string; actor: string | null; kind: string; details: string }>(
    "SELECT action, actor_user_id AS actor, actor_kind AS kind, details FROM audit_events WHERE target_type = 'user' AND target_id = ? ORDER BY occurred_at, id",
    [id]
  );
}

async function sessionCount(id: string): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
    [id]
  );
  return Number(row?.n);
}

async function preview(): Promise<Preview> {
  const res = await ctx.authed('GET', path());
  expect(res.status).toBe(200);
  return (await json<{ data: Preview }>(res)).data;
}

describe('an admin previewing another account’s deletion', () => {
  test('sees the same counts and shared cars the account owner sees', async () => {
    const sharee = await createInvitee(ctx, 'admin-deletion-sharee');
    await seedCar(ctx, TARGET_CAR, target.id);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('admin-deletion-share', ?, ?, ?, 'viewer', 'accepted')",
      [TARGET_CAR, target.id, sharee.id]
    );
    const shown = await preview();
    const own = await target.request('GET', '/api/v1/auth/deletion');
    expect(shown).toEqual((await json<{ data: Preview }>(own)).data);
    expect(shown.sharedVehicles.map((car) => car.id)).toEqual([TARGET_CAR]);
    expect(shown.removes.vehicles).toBe(1);
  });

  test('needs server.users.delete and another existing account', async () => {
    expect((await target.request('GET', path(ctx.user.id))).status).toBe(403);
    expect((await ctx.authed('GET', path(ctx.user.id))).status).toBe(403);
    expect((await ctx.authed('GET', path('nobody'))).status).toBe(404);
  });

  test('cannot look at a role manager without managing roles', async () => {
    await assignServerRole(appContext().asyncDb, target.id, 'admin');
    await ctx.sql.run(
      "DELETE FROM role_assignments WHERE user_id = ? AND role_id = 'builtin_admin'",
      [ctx.user.id]
    );
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('admin-deletion-allow', ?, 'server', NULL, 'server.users.delete', 'allow')",
      [ctx.user.id]
    );
    expect((await ctx.authed('GET', path())).status).toBe(403);
    expect((await ctx.authed('POST', path(), CONFIRM)).status).toBe(403);
  });
});

describe('an admin scheduling another account’s deletion', () => {
  test('schedules it for seven days, signs the account out and records who asked', async () => {
    expect(await sessionCount(target.id)).toBe(1);
    const res = await ctx.authed('POST', path(), CONFIRM);
    expect(res.status, await res.clone().text()).toBe(200);
    const requestedAt = startMs / 1000;
    expect((await json<{ data: unknown }>(res)).data).toEqual({
      requestedAt,
      purgeAt: requestedAt + 604_800,
    });
    expect(await sessionCount(target.id)).toBe(0);
    expect(await sessionCount(ctx.user.id)).toBe(1);
    expect((await preview()).purgeAt).toBe(requestedAt + 604_800);
    expect(await audits()).toEqual([
      {
        action: 'account.deletion_scheduled',
        actor: ctx.user.id,
        kind: 'user',
        details: JSON.stringify({ graceDays: 7 }),
      },
    ]);
  });

  test('the record of who asked and the completion outlast the account', async () => {
    expect((await ctx.authed('POST', path(), CONFIRM)).status).toBe(200);
    expect(await purgeDueAccountDeletions(new Date(startMs + WEEK_MS))).toBe(1);
    expect(await ctx.sql.get('SELECT id FROM users WHERE id = ?', [target.id])).toBeNull();
    expect((await audits()).map(({ action, actor, kind }) => ({ action, actor, kind }))).toEqual([
      { action: 'account.deletion_scheduled', actor: ctx.user.id, kind: 'user' },
      { action: 'account.deletion_completed', actor: null, kind: 'system' },
    ]);
  });

  test('needs DELETE typed, and waits for the shared cars like the owner would', async () => {
    expect((await ctx.authed('POST', path(), { confirm: 'delete' })).status).toBe(400);
    const sharee = await createInvitee(ctx, 'admin-deletion-sharee');
    await seedCar(ctx, TARGET_CAR, target.id);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('admin-deletion-share', ?, ?, ?, 'viewer', 'accepted')",
      [TARGET_CAR, target.id, sharee.id]
    );
    const refused = await ctx.authed('POST', path(), CONFIRM);
    expect(refused.status).toBe(409);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe('SHARED_VEHICLES');
    expect(await sessionCount(target.id)).toBe(1);
    expect(await audits()).toEqual([]);
  });

  test('a member cannot, and an admin uses their own settings for their own account', async () => {
    expect((await target.request('POST', path(ctx.user.id), CONFIRM)).status).toBe(403);
    expect((await ctx.authed('POST', path(ctx.user.id), CONFIRM)).status).toBe(403);
    expect((await ctx.authed('POST', path('nobody'), CONFIRM)).status).toBe(404);
    expect(await audits(ctx.user.id)).toEqual([]);
  });

  test('another admin can be deleted while one full admin stays', async () => {
    await assignServerRole(appContext().asyncDb, target.id, 'admin');
    expect((await ctx.authed('POST', path(), CONFIRM)).status).toBe(200);
  });
});
