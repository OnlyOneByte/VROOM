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
import { type AdminActor, scheduleDeletionByAdmin } from '../admin-deletion';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const ROLE_LOCK = "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))";
const LAST_ADMIN = 'Make someone else a full admin before this account is deleted';
const OUTRANKED = 'Only someone who can manage roles can delete this account';
const FORBIDDEN = "You don't have permission to do that";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'admin account deletion from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_admin_deletion_${crypto.randomUUID().replaceAll('-', '')}`;
    const server = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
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
      await server.unsafe(`CREATE DATABASE ${name}`);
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
      await server.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await server.close();
    });

    beforeEach(async () => {
      await holder.unsafe('rollback').catch(() => undefined);
      await watcher.unsafe(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
    });

    async function account(role: 'member' | 'admin'): Promise<{ id: string; email: string }> {
      const id = `two-conn-admin-deletion-${++serial}`;
      const email = `${id}@vroom.test`;
      const db = appContext().asyncDb;
      await db.insert(users).values({ id, email, displayName: id });
      await assignServerRole(db, id, role);
      return { id, email };
    }

    async function allow(userId: string, permission: string): Promise<void> {
      await watcher.unsafe(
        "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, $3, 'allow')",
        [`${userId}-allow-${permission}`, userId, permission]
      );
    }

    async function actor(...permissions: string[]): Promise<AdminActor> {
      const { id } = await account('member');
      for (const permission of ['server.users.delete', ...permissions]) await allow(id, permission);
      const sessionId = `${id}-session`;
      await watcher.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
        sessionId,
        id,
        Math.floor(Date.now() / 1000) + 3600,
      ]);
      return { id, sessionId };
    }

    function request(by: AdminActor, target: { id: string; email: string }): Promise<string> {
      return scheduleDeletionByAdmin(by, target.id, target.email).then(
        () => 'scheduled',
        (error: Error) => error.message
      );
    }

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

    async function nothingScheduledFor(userId: string): Promise<void> {
      const due = (await watcher.unsafe('select deletion_due_at from users where id = $1', [
        userId,
      ])) as { deletion_due_at: unknown }[];
      expect(due[0]?.deletion_due_at ?? null).toBeNull();
      const audits = (await watcher.unsafe('select id from audit_events where target_id = $1', [
        userId,
      ])) as unknown[];
      expect(audits).toEqual([]);
    }

    test(
      'an uncommitted grant that makes the target outrank the caller holds the request, which then refuses',
      async () => {
        await account('admin');
        const deleter = await actor();
        const target = await account('member');
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          "insert into role_assignments (id, user_id, role_id, scope_id) values ($1, $2, 'builtin_admin', null)",
          [`${target.id}-made-admin`, target.id]
        );
        const pending = request(deleter, target);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await pending).toBe(OUTRANKED);
        await nothingScheduledFor(target.id);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted denial of server.users.delete to the caller holds the request, which then refuses',
      async () => {
        await account('admin');
        const deleter = await actor();
        const target = await account('member');
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values ($1, $2, 'server', null, 'server.users.delete', 'deny')",
          [`${deleter.id}-deny`, deleter.id]
        );
        const pending = request(deleter, target);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await pending).toBe(FORBIDDEN);
        await nothingScheduledFor(target.id);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an uncommitted schedule of the other full admin holds the request, which then refuses as the last admin',
      async () => {
        const leaving = await account('admin');
        const staying = await account('admin');
        const manager = await actor(ROLE_MANAGE_PERMISSION);
        const now = Math.floor(Date.now() / 1000);
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        await holder.unsafe(
          'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
          [now, now + 604_800, staying.id]
        );
        const pending = request(manager, leaving);
        expect(await waitingOnLocks(1)).toBe(true);
        await holder.unsafe('commit');
        expect(await pending).toBe(LAST_ADMIN);
        await nothingScheduledFor(leaving.id);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'two admin requests that would each remove one of the last two full admins: one schedules, the other refuses',
      async () => {
        const first = await account('admin');
        const second = await account('admin');
        const manager = await actor(ROLE_MANAGE_PERMISSION);
        await holder.unsafe('begin');
        await holder.unsafe(ROLE_LOCK);
        const both = [request(manager, first), request(manager, second)];
        expect(await waitingOnLocks(2)).toBe(true);
        await holder.unsafe('commit');
        expect((await Promise.all(both)).sort()).toEqual([LAST_ADMIN, 'scheduled']);
        const due = (await watcher.unsafe(
          'select id from users where id in ($1, $2) and deletion_due_at is not null',
          [first.id, second.id]
        )) as unknown[];
        expect(due).toHaveLength(1);
      },
      TEST_TIMEOUT_MS
    );
  }
);
