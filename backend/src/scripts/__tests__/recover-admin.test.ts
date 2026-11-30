import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { DEMO_USER_ID } from '../../api/auth/demo-account';
import { appContext } from '../../app-context';
import {
  auditEvents,
  permissionOverrides,
  roleAssignments,
  serverSettings,
  users,
} from '../../db/schema';
import { assignServerRole, builtInRoleId } from '../../permissions/grants';
import {
  createTestApp,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { describeRecovery, RecoveryError, recoverAdmin } from '../recover-admin';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

const db = () => appContext().asyncDb;

async function removeEveryAdmin(): Promise<void> {
  await db()
    .delete(roleAssignments)
    .where(
      and(eq(roleAssignments.roleId, builtInRoleId('admin')), isNull(roleAssignments.scopeId))
    );
}

async function recoveryRows() {
  return db().select().from(auditEvents).where(eq(auditEvents.action, 'admin.recovered'));
}

async function canReadAudit(userId: string): Promise<boolean> {
  const { request } = await requestAs(ctx, userId);
  return (await request('GET', '/api/v1/admin/audit')).status === 200;
}

describe('recovering an admin', () => {
  test('works when the server has no admin at all', async () => {
    await removeEveryAdmin();
    const report = await recoverAdmin(db(), ctx.user.email.toUpperCase());

    expect(report).toMatchObject({
      userId: ctx.user.id,
      enabled: false,
      approved: false,
      promoted: true,
    });
    expect(await canReadAudit(ctx.user.id)).toBe(true);
    const [row] = await recoveryRows();
    expect(row).toMatchObject({
      actorUserId: null,
      actorKind: 'recovery',
      targetType: 'user',
      targetId: ctx.user.id,
    });
    expect(JSON.parse(row?.details ?? '{}')).toEqual({
      enabled: false,
      approved: false,
      promoted: true,
      clearedDenials: 0,
    });
    const [settings] = await db().select().from(serverSettings);
    expect(settings?.adminAssignedAt).not.toBeNull();
  });

  test('turns a turned-off admin back on when every admin is off', async () => {
    await assignServerRole(db(), ctx.user.id, 'admin');
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, ctx.user.id));

    const report = await recoverAdmin(db(), ctx.user.email);

    expect(report).toMatchObject({ enabled: true, promoted: false });
    expect(await canReadAudit(ctx.user.id)).toBe(true);
    expect(describeRecovery(report)).toBe(
      `Recovered ${ctx.user.email}: turned the account back on.`
    );
  });

  test('approves a waiting account it recovers', async () => {
    await removeEveryAdmin();
    await db()
      .update(users)
      .set({ pendingApprovalAt: new Date() })
      .where(eq(users.id, ctx.user.id));

    const report = await recoverAdmin(db(), ctx.user.email);

    expect(report).toMatchObject({ approved: true, promoted: true });
    expect(await canReadAudit(ctx.user.id)).toBe(true);
  });

  test('removes server permission denials that would block the recovered admin', async () => {
    await removeEveryAdmin();
    for (const permission of ['server.roles.manage', 'server.audit.read']) {
      await db()
        .insert(permissionOverrides)
        .values({ userId: ctx.user.id, scope: 'server', permission, effect: 'deny' });
    }

    const report = await recoverAdmin(db(), ctx.user.email);

    expect(report.clearedDenials).toBe(2);
    expect(await canReadAudit(ctx.user.id)).toBe(true);
    expect(describeRecovery(report)).toBe(
      `Recovered ${ctx.user.email}: made it an admin, removed 2 server permission denials.`
    );
    const [row] = await recoveryRows();
    expect(JSON.parse(row?.details ?? '{}')).toMatchObject({ clearedDenials: 2 });
  });

  test('matches an email stored with capitals', async () => {
    await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
      'mixed-case',
      'Mixed.Case@Example.com',
      'Mixed',
    ]);
    expect((await recoverAdmin(db(), 'mixed.case@example.com')).userId).toBe('mixed-case');
  });

  test('says when there was nothing to change', async () => {
    await assignServerRole(db(), ctx.user.id, 'admin');
    const report = await recoverAdmin(db(), ctx.user.email);
    expect(describeRecovery(report)).toBe(
      `Recovered ${ctx.user.email}: nothing to change, it was already an admin.`
    );
  });

  test('refuses an unknown email, an empty one and the demo account, and records nothing', async () => {
    await ctx.sql.run(
      'INSERT INTO users (id, email, display_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      [DEMO_USER_ID, 'demo-recover@example.com', 'Demo']
    );
    for (const email of ['nobody@example.com', '  ', 'demo-recover@example.com']) {
      await expect(recoverAdmin(db(), email)).rejects.toBeInstanceOf(RecoveryError);
    }
    expect(await recoveryRows()).toHaveLength(0);
  });
});

describe.skipIf(ON_POSTGRES)('the recovery command', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vroom-recover-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(args: string[]) {
    const result = Bun.spawnSync(
      ['bun', '--env-file=/dev/null', 'run', 'src/scripts/recover-admin.ts', ...args],
      {
        cwd: join(import.meta.dir, '../../..'),
        env: {
          ...process.env,
          DATABASE_URL: join(dir, 'vroom.db'),
          NODE_ENV: 'test',
          LOG_LEVEL: 'error',
        },
        timeout: 30_000,
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    return { code: result.exitCode, output: `${result.stdout}${result.stderr}` };
  }

  test('exits non-zero with a plain reason when the email is unknown or missing', () => {
    const unknown = run(['--email', 'nobody@example.com']);
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain('No account on this server uses that email');
    const missing = run([]);
    expect(missing.code).toBe(1);
    expect(missing.output).toContain('--email <email>');
  }, 70_000);

  test('recovers an account by email and says what changed', () => {
    expect(run(['--email', 'nobody@example.com']).code).toBe(1);
    const file = new Database(join(dir, 'vroom.db'));
    file.run('INSERT OR IGNORE INTO server_settings (id) VALUES (1)');
    file.run('UPDATE server_settings SET admin_assigned_at = NULL');
    file.run(
      "INSERT INTO users (id, email, display_name, created_at) VALUES ('older', 'older@example.com', 'Older', 1)"
    );
    file.run(
      "INSERT INTO users (id, email, display_name) VALUES ('host-1', 'owner@example.com', 'Owner')"
    );
    file.close();
    const recovered = run(['--email=Owner@Example.com']);
    expect(recovered.code, recovered.output).toBe(0);
    expect(recovered.output).toContain('Recovered owner@example.com: made it an admin.');
    const after = new Database(join(dir, 'vroom.db'));
    const admins = after
      .query("SELECT user_id FROM role_assignments WHERE role_id = 'builtin_admin'")
      .all();
    after.close();
    expect(admins).toEqual([{ user_id: 'host-1' }]);
  }, 70_000);
});
