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
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { DELETION_GRACE_DAYS, purgeAccount, scheduleDeletion } from '../deletion';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const GRACE_MS = DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000;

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

    async function exists(userId: string): Promise<boolean> {
      const rows = (await watcher.unsafe('select id from users where id = $1', [userId])) as {
        id: string;
      }[];
      return rows.length === 1;
    }

    async function requestDueNow(userId: string): Promise<Date> {
      const requestedAt = Math.floor(Date.now() / 1000);
      await watcher.unsafe('update users set deletion_requested_at = $1 where id = $2', [
        requestedAt,
        userId,
      ]);
      return new Date(requestedAt * 1000 + GRACE_MS);
    }

    test(
      'a sign-in that cancels while the purge waits for the account keeps the account',
      async () => {
        const userId = await account('member');
        const due = await requestDueNow(userId);
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        await holder.unsafe('update users set deletion_requested_at = null where id = $1', [
          userId,
        ]);
        const purge = purgeAccount(userId, due);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('not_due');
        expect(await exists(userId)).toBe(true);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a session a sign-in commits while the request waits is ended with the others',
      async () => {
        const userId = await account('member');
        await holder.unsafe('begin');
        await holder.unsafe('select id from users where id = $1 for no key update', [userId]);
        await holder.unsafe('insert into sessions (id, user_id, expires_at) values ($1, $2, $3)', [
          `${userId}-late-session`,
          userId,
          Math.floor(Date.now() / 1000) + 3600,
        ]);
        const target = { id: userId, managesRoles: false, fullAdmin: false };
        const scheduled = scheduleDeletion(target, target);
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect((await scheduled).purgeAt).toBeGreaterThan(0);
        const left = (await watcher.unsafe('select id from sessions where user_id = $1', [
          userId,
        ])) as unknown[];
        expect(left).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'the purge of one admin and the demotion of the other cannot both go through',
      async () => {
        await watcher.unsafe(
          "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
        );
        const leaving = await account('admin');
        const staying = await account('admin');
        const due = await requestDueNow(leaving);
        await holder.unsafe('begin');
        await holder.unsafe("select pg_advisory_xact_lock(hashtextextended('role-managers', 0))");
        await holder.unsafe(
          "delete from role_assignments where user_id = $1 and scope_id is null and role_id = 'builtin_admin'",
          [staying]
        );
        const purge = purgeAccount(leaving, due).then(
          (outcome) => outcome,
          (error: Error) => error.message
        );
        expect(await untilWaiting()).toBe(true);
        await holder.unsafe('commit');
        expect(await purge).toBe('Make someone else a full admin before this account is deleted');
        expect(await exists(leaving)).toBe(true);
      },
      TEST_TIMEOUT_MS
    );
  }
);
