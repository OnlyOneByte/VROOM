import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { serverSettings, users } from '../../../db/schema';
import {
  assignServerRole,
  ROLE_MANAGE_PERMISSION,
  syncBuiltInRoles,
} from '../../../permissions/grants';
import { FULL_ADMIN_PERMISSIONS } from '../../../permissions/server-admins';
import { scheduleDeletion } from '../deletion';
import { purgeAccount } from '../deletion-purge';
import { storedSessionId } from '../session-id';
import { confirmSignIn } from '../sign-in-confirm';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'account deletion from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_deletion_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
    let holder: ReservedSQL;
    let serial = 0;

    async function reserve(): Promise<ReservedSQL> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return reserved;
    }

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect();
      const pooled = openAsyncPostgres(Array.isArray(connected) ? connected : [connected]);
      installAppContext(createPostgresAppContext(pooled.db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      watcher = await reserve();
      holder = await reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    beforeEach(async () => {
      await holder.unsafe('rollback').catch(() => undefined);
    });

    async function account(role: 'member' | 'admin'): Promise<string> {
      const id = `two-conn-deletion-${++serial}`;
      const db = appContext().asyncDb;
      await db.insert(users).values({ id, email: `${id}@vroom.test`, displayName: id });
      await assignServerRole(db, id, role);
      return id;
    }

    async function untilWaiting(): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) >= 1) return true;
        await sleep(20);
      }
      return false;
    }

    async function signedIn(userId: string): Promise<string> {
      const sessionId = `${userId}-session`;
      await watcher.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
        sessionId,
        userId,
        Math.floor(Date.now() / 1000) + 3600,
      ]);
      return sessionId;
    }

    async function dueAt(userId: string): Promise<unknown> {
      const rows = (await watcher.unsafe('select deletion_due_at from users where id = $1', [
        userId,
      ])) as { deletion_due_at: unknown }[];
      return rows[0]?.deletion_due_at ?? null;
    }

    async function twoAdmins(): Promise<{ leaving: string; staying: string; sessionId: string }> {
      await watcher.unsafe(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
      const leaving = await account('admin');
      const staying = await account('admin');
      return { leaving, staying, sessionId: await signedIn(leaving) };
    }

    function requestLeave(leaving: string, sessionId: string): Promise<string> {
      return scheduleDeletion({ id: leaving, sessionId }).then(
        () => 'scheduled',
        (error: Error) => error.message
      );
    }

    const ROLE_LOCK = "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))";
    const FULL_ADMIN_ONLY = FULL_ADMIN_PERMISSIONS.find(
      (p) => p !== ROLE_MANAGE_PERMISSION
    ) as string;

    async function holderOverride(userId: string, permission: string, effect: 'allow' | 'deny') {
      await holder.unsafe(
        "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, $3, $4)",
        [`${userId}-${effect}-${permission}`, userId, permission, effect]
      );
    }

    async function holderMakesAdmin(userId: string) {
      await holder.unsafe(
        "insert into role_assignments (id, user_id, role_id, scope_id) values ($1, $2, 'builtin_admin', null)",
        [`${userId}-made-admin`, userId]
      );
    }

    const LAST_ADMIN = 'Make someone else a full admin before this account is deleted';

    test(
      'a session a sign-in commits while the request waits is ended with the others',
      async () => {
        const userId = await account('member');
        const sessionId = await signedIn(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        await holder.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
          `${userId}-late-session`,
          userId,
          Math.floor(Date.now() / 1000) + 3600,
        ]);
        const scheduled = scheduleDeletion({ id: userId, sessionId });
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect((await scheduled).dueAt).toBeGreaterThan(0);
        const left = (await watcher.unsafe('select id from sessions where user_id = $1', [
          userId,
        ])) as unknown[];
        expect(left).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted turn-off of the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe('update users set disabled_at = $1 where id = $2', [
          Math.floor(Date.now() / 1000),
          staying,
        ]);
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted demotion of the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          "delete from role_assignments where user_id = $1 and scope_id is null and role_id = 'builtin_admin'",
          [staying]
        );
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'with the other admin left in place the held request goes through once the holder commits',
      async () => {
        const { leaving, sessionId } = await twoAdmins();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe('scheduled');
        expect(await dueAt(leaving)).not.toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    async function adminAndMember(): Promise<{ admin: string; member: string; sessionId: string }> {
      await watcher.unsafe(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
      const admin = await account('admin');
      const member = await account('member');
      return { admin, member, sessionId: await signedIn(member) };
    }

    test(
      'an uncommitted hand-over that makes a plain member the last full admin holds the request, which then refuses',
      async () => {
        const { admin, member, sessionId } = await adminAndMember();
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holderMakesAdmin(member);
        await holderOverride(admin, FULL_ADMIN_ONLY, 'deny');
        const leave = requestLeave(member, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(member)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted hand-over that makes a role-manage delegate the last full admin holds the request, which then refuses',
      async () => {
        const { admin, member, sessionId } = await adminAndMember();
        await watcher.unsafe(
          "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, $3, 'allow')",
          [`${member}-delegate`, member, ROLE_MANAGE_PERMISSION]
        );
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holderMakesAdmin(member);
        await holderOverride(admin, FULL_ADMIN_ONLY, 'deny');
        const leave = requestLeave(member, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(member)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted schedule by the other admin holds the request, which then refuses',
      async () => {
        const { leaving, staying, sessionId } = await twoAdmins();
        const now = Math.floor(Date.now() / 1000);
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
          [now, now + 604_800, staying]
        );
        const leave = requestLeave(leaving, sessionId);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await leave).toBe(LAST_ADMIN);
        expect(await dueAt(leaving)).toBeNull();
      },
      TEST_TIMEOUT_MS
    );

    async function waitingOnLocks(count: number): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'"
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) >= count) return true;
        await sleep(20);
      }
      return false;
    }

    async function dueNow(userId: string): Promise<void> {
      const now = Math.floor(Date.now() / 1000);
      await watcher.unsafe(
        'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
        [now - 604_860, now - 60, userId]
      );
    }

    async function deletedAudits(userId: string): Promise<unknown[]> {
      return (await watcher.unsafe(
        "select id from audit_events where action = 'account.deleted' and target_id = $1",
        [userId]
      )) as unknown[];
    }

    test(
      'a sign-in that cancels before the purge keeps a usable session and no deletion audit',
      async () => {
        const userId = await account('member');
        await dueNow(userId);
        const token = `${userId}-signed-in-again`;
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        await holder.unsafe(
          'update users set deletion_requested_at = null, deletion_due_at = null where id = $1',
          [userId]
        );
        await holder.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
          storedSessionId(token),
          userId,
          Math.floor(Date.now() / 1000) + 3600,
        ]);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('not_due');
        const { user } = await appContext().lucia.validateSession(token);
        expect(user?.id).toBe(userId);
        expect(await deletedAudits(userId)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a sign-in behind a purge that waits on a storage disconnect confirms no session',
      async () => {
        const userId = await account('member');
        const storage = `${userId}-storage`;
        await watcher.unsafe(
          "insert into user_providers (id, user_id, domain, provider_type, provider_account_id, display_name, credentials) values ($1, $2, 'auth', 'github', $3, 'github', '')",
          [`${userId}-link`, userId, `${userId}-gh`]
        );
        await watcher.unsafe(
          "insert into user_providers (id, user_id, domain, provider_type, display_name, credentials) values ($1, $2, 'storage', 'fake', 'Fake', '')",
          [storage, userId]
        );
        const sessionId = await signedIn(userId);
        await dueNow(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from user_providers where id = $1 for update', [storage]);
        const purge = purgeAccount(userId);
        expect(await waitingOnLocks(1)).toBe(true);
        const signIn = confirmSignIn(userId, 'github', `${userId}-gh`, sessionId);
        expect(await waitingOnLocks(2)).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('purged');
        expect(await signIn).toBe(false);
        const left = (await watcher.unsafe('select id from sessions where user_id = $1', [
          userId,
        ])) as unknown[];
        expect(left).toEqual([]);
        expect((await deletedAudits(userId)).length).toBe(1);
      },
      TEST_TIMEOUT_MS
    );
  }
);
