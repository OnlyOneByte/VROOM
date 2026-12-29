import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { positionalPlaceholders, type SqlParam } from '../../../test-helpers/test-sql';
import { pauseFirstCallBefore, setCurrency } from '../../sync/__tests__/money-lock-fixtures';
import { backupService } from '../../sync/backup-service';
import { restoreService } from '../../sync/restore';

const TIMEOUT_MS = 30_000;
const STAGGER_MS = 300;
const BLOCKED_WITHIN_MS = 10_000;
const ROLE_LOCK = "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))";
const UNDER_ROLE_LOCK = `with held as (${ROLE_LOCK})`;
const LOCKS_THE_ACCOUNT_ROW_FOR_UPDATE =
  /select 1 from "users" where "users"\."id" = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for update\)/;
const DENY_DELETE = `${UNDER_ROLE_LOCK} update permission_overrides set effect = 'deny' where user_id = ? and scope = 'server' and permission = 'server.users.delete' and exists (select 1 from held)`;

type Request = Awaited<ReturnType<ServerApp['signIn']>>;

interface Account {
  id: string;
  email: string;
  request: Request;
}

interface Hold {
  pid: number;
  release(): Promise<void>;
}

interface Watched {
  settled: boolean;
}

function watched(promise: Promise<unknown>): Watched {
  const state = { settled: false };
  promise
    .finally(() => {
      state.settled = true;
    })
    .catch(() => undefined);
  return state;
}

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'admin account deletion from two backend connections on a real Postgres server',
  () => {
    let server: ServerApp;
    let holders: InstanceType<typeof Bun.SQL>;
    let serial = 0;

    beforeAll(async () => {
      server = await openServerApp();
      const [row] = await server.query<{ name: string }>('select current_database() as name');
      holders = new Bun.SQL(databaseUrl(SERVER_URL ?? '', row?.name ?? ''), { max: 2 });
    }, TIMEOUT_MS);

    afterAll(async () => {
      await holders?.close();
      await server?.close();
    });

    beforeEach(async () => {
      await server.query(
        "delete from role_assignments where scope_id is null and role_id = 'builtin_admin'"
      );
    });

    async function account(role: 'member' | 'admin' = 'member'): Promise<Account> {
      const id = `two-conn-admin-deletion-${++serial}`;
      return { id, email: `${id}@vroom.test`, request: await server.signIn(id, role) };
    }

    async function allow(userId: string, permission: string): Promise<void> {
      await server.query(
        "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values (?, ?, 'server', null, ?, 'allow')",
        [`${userId}-allow-${permission}`, userId, permission]
      );
    }

    async function deleter(...permissions: string[]): Promise<Account> {
      const actor = await account();
      for (const permission of ['server.users.delete', ...permissions]) {
        await allow(actor.id, permission);
      }
      return actor;
    }

    function schedule(by: Account, target: Account): () => Promise<number> {
      return () =>
        by
          .request('POST', `/api/v1/admin/users/${target.id}/deletion`, { confirm: target.email })
          .then((res) => res.status);
    }

    function scheduleAnswer(by: Account, target: Account): () => Promise<string> {
      return async () => {
        const res = await by.request('POST', `/api/v1/admin/users/${target.id}/deletion`, {
          confirm: target.email,
        });
        const body = (await res.json()) as { error?: { code: string } };
        return `${res.status} ${body.error?.code ?? 'ok'}`;
      };
    }

    async function previewCount(by: Account, target: Account): Promise<number> {
      const res = await by.request('GET', `/api/v1/admin/users/${target.id}/deletion`);
      return ((await res.json()) as { data: { sharedVehicleCount: number } }).data
        .sharedVehicleCount;
    }

    async function nothingScheduledFor(userId: string): Promise<void> {
      const [row] = await server.query<{ due: unknown }>(
        'select deletion_due_at as due from users where id = ?',
        [userId]
      );
      expect(row?.due ?? null).toBeNull();
      const audits = await server.query(
        "select id from audit_events where target_id = ? and action like 'account.%'",
        [userId]
      );
      expect(audits).toEqual([]);
    }

    async function sessionsOf(userId: string): Promise<number> {
      const [row] = await server.query<{ n: number }>(
        'select count(*)::int as n from sessions where user_id = ?',
        [userId]
      );
      return row?.n ?? 0;
    }

    async function carOf(owner: Account, carId: string): Promise<void> {
      await server.query(
        "insert into vehicles (id, user_id, make, model, year) values (?, ?, 'Toyota', 'Camry', 2022)",
        [carId, owner.id]
      );
    }

    async function starting(
      statement: string,
      params: readonly SqlParam[]
    ): Promise<Hold & { ran: Promise<void> }> {
      const holder = await holders.reserve();
      await holder.unsafe('BEGIN');
      const [row] = (await holder.unsafe('select pg_backend_pid() as pid')) as { pid: number }[];
      const query = holder.unsafe(positionalPlaceholders(statement), [...params]);
      const ran = query.then(() => undefined);
      ran.catch(() => undefined);
      return {
        pid: Number(row?.pid),
        ran,
        release: async () => {
          try {
            await ran;
            await holder.unsafe('COMMIT');
          } finally {
            holder.release();
          }
        },
      };
    }

    async function holding(statement: string, params: readonly SqlParam[]): Promise<Hold> {
      const held = await starting(statement, params);
      await held.ran;
      return held;
    }

    function waiterOn(blocker?: number): Promise<{ pid: number; query: string }[]> {
      const backends = 'select pid, query from pg_stat_activity where datname = current_database()';
      if (blocker === undefined) {
        return server.query(`${backends} and cardinality(pg_blocking_pids(pid)) > 0 limit 1`);
      }
      return server.query(`${backends} and ?::int = any(pg_blocking_pids(pid)) limit 1`, [blocker]);
    }

    async function untilWaiting(request: Watched, blocker?: number): Promise<string> {
      return (await untilWaiter(request, blocker)).query;
    }

    async function untilWaiter(
      request: Watched,
      blocker?: number
    ): Promise<{ pid: number; query: string }> {
      const deadline = performance.now() + BLOCKED_WITHIN_MS;
      for (;;) {
        const [row] = await waiterOn(blocker);
        if (row) return { pid: Number(row.pid), query: row.query };
        if (request.settled) throw new Error('The request finished without waiting on a lock');
        if (performance.now() > deadline) throw new Error('The request never waited on a lock');
      }
    }

    async function untilDatabaseClockPasses(epochSeconds: number): Promise<void> {
      const deadline = performance.now() + BLOCKED_WITHIN_MS;
      for (;;) {
        const [row] = await server.query<{ passed: boolean }>(
          'select extract(epoch from clock_timestamp()) > ? as passed',
          [epochSeconds]
        );
        if (row?.passed) return;
        if (performance.now() > deadline) throw new Error('The database clock never passed');
      }
    }

    const SHARE =
      "insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) values (?, ?, ?, ?, 'editor', 'accepted')";

    const HAND_OVER = `with offer as (insert into vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, old_owner_stays, expires_at) values (?, ?, 'Camry', ?, ?, 'accepted', false, floor(extract(epoch from clock_timestamp()))::bigint + 86400) returning vehicle_id), moved as (update vehicles set user_id = ? where id in (select vehicle_id from offer) returning id), dropped as (delete from vehicle_shares where vehicle_id in (select id from moved) and shared_with_id = ? returning id) update vehicle_shares set owner_id = ? where vehicle_id in (select id from moved) and shared_with_id <> ?`;

    async function memberOfACarWithADeclinedShare(): Promise<{
      to: Account;
      handOver: readonly SqlParam[];
    }> {
      const from = await account();
      const to = await account();
      const third = await account();
      const car = `${from.id}-car`;
      await carOf(from, car);
      await server.query(SHARE, [`${car}-member`, car, from.id, to.id]);
      await server.query(
        "insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) values (?, ?, ?, ?, 'viewer', 'declined')",
        [`${car}-declined`, car, from.id, third.id]
      );
      return {
        to,
        handOver: [`${car}-offer`, car, from.id, to.id, to.id, to.id, to.id, to.id],
      };
    }

    async function backupAddingASharedCar(owner: Account, sharee: Account): Promise<Buffer> {
      const car = `${owner.id}-car-b`;
      await carOf(owner, car);
      await server.query(
        "insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) values (?, ?, ?, ?, 'editor', 'accepted', ?)",
        [`${car}-share`, car, owner.id, sharee.id, sharee.email]
      );
      const zip = await backupService.exportAsZip(owner.id);
      await server.query('delete from vehicle_shares where vehicle_id = ?', [car]);
      await server.query('delete from vehicles where id = ?', [car]);
      return zip;
    }

    test(
      'a server role given out over the API holds a deletion that started after it, which then refuses',
      async () => {
        const admin = await account('admin');
        const by = await deleter();
        const target = await account();
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          [target.id],
          [
            () =>
              admin
                .request('POST', '/api/v1/role-assignments', {
                  userId: target.id,
                  roleId: 'builtin_admin',
                })
                .then((res) => res.status),
            schedule(by, target),
          ],
          STAGGER_MS,
          2
        );
        expect(statuses).toEqual([201, 403]);
        await nothingScheduledFor(target.id);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted denial of server.users.delete to the caller holds the request, which then refuses',
      async () => {
        await account('admin');
        const by = await deleter();
        const target = await account();
        const statuses = await server.whileHolding(DENY_DELETE, [by.id], [schedule(by, target)]);
        expect(statuses).toEqual([403]);
        await nothingScheduledFor(target.id);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted schedule of the other full admin holds the request, which then refuses as the last admin',
      async () => {
        const leaving = await account('admin');
        const staying = await account('admin');
        const manager = await deleter('server.roles.manage');
        const now = Math.floor(Date.now() / 1000);
        const statuses = await server.whileHolding(
          `${UNDER_ROLE_LOCK} update users set deletion_requested_at = ?, deletion_due_at = ? where id = ? and exists (select 1 from held)`,
          [now, now + 604_800, staying.id],
          [schedule(manager, leaving)]
        );
        expect(statuses).toEqual([409]);
        await nothingScheduledFor(leaving.id);
      },
      TIMEOUT_MS
    );

    test(
      'two admin requests that would each remove one of the last two full admins: one schedules, the other refuses',
      async () => {
        const first = await account('admin');
        const second = await account('admin');
        const manager = await deleter('server.roles.manage');
        const statuses = await server.whileHolding(
          ROLE_LOCK,
          [],
          [schedule(manager, first), schedule(manager, second)],
          0,
          2
        );
        expect([...statuses].sort()).toEqual([200, 409]);
        const due = await server.query(
          'select id from users where id in (?, ?) and deletion_due_at is not null',
          [first.id, second.id]
        );
        expect(due).toHaveLength(1);
      },
      TIMEOUT_MS
    );

    test(
      'a merge restore of the same account that adds a shared car serializes with the request without a deadlock, which then refuses with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        await setCurrency(owner.id, 'USD');
        const zip = await backupAddingASharedCar(owner, sharee);
        await carOf(owner, `${owner.id}-car-a`);
        const deadlocksBefore = await server.deadlocks();
        const held = pauseFirstCallBefore(restoreService, 'insertBackupData');
        try {
          const restore = restoreService.restoreFromBackup(owner.id, zip, 'merge');
          restore.catch(() => undefined);
          await held.reached;
          const answer = scheduleAnswer(by, owner)();
          const waitingOn = await untilWaiting(watched(answer));
          held.resume();

          expect(waitingOn).toContain('pg_advisory_xact_lock');
          expect(await restore).toMatchObject({ success: true });
          expect(await answer).toBe('409 has_shared_cars');
        } finally {
          held.restore();
        }
        expect(await server.deadlocks()).toBe(deadlocksBefore);
        expect(
          await server.query('select id from vehicle_shares where owner_id = ?', [owner.id])
        ).toHaveLength(1);
        await nothingScheduledFor(owner.id);
      },
      TIMEOUT_MS
    );

    test(
      'a car shared after the preview but before the request holds its locks is refused with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        const car = `${owner.id}-car`;
        await carOf(owner, car);
        expect(await previewCount(by, owner)).toBe(0);
        const holder = await holding(SHARE, [`${owner.id}-share`, car, owner.id, sharee.id]);
        const answer = scheduleAnswer(by, owner)();
        try {
          await untilWaiting(watched(answer), holder.pid);
        } finally {
          await holder.release();
        }

        expect(await answer).toBe('409 has_shared_cars');
        await nothingScheduledFor(owner.id);
      },
      TIMEOUT_MS
    );

    test(
      'a caller session that expires while the request waits on a car lock is refused and schedules nothing',
      async () => {
        await account('admin');
        const by = await deleter();
        const target = await account();
        const car = `${target.id}-car`;
        await carOf(target, car);
        const holder = await holding('select 1 from vehicles where id = ? for update', [car]);
        const status = schedule(by, target)();
        try {
          await untilWaiting(watched(status), holder.pid);
          const [expiry] = await server.query<{ at: number }>(
            'update sessions set expires_at = floor(extract(epoch from clock_timestamp()))::bigint + 1 where user_id = ? returning expires_at as at',
            [by.id]
          );
          await untilDatabaseClockPasses(Number(expiry?.at) + 1);
        } finally {
          await holder.release();
        }

        expect(await status).toBe(401);
        await nothingScheduledFor(target.id);
        expect(await sessionsOf(target.id)).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted hand-over to the account where the old owner stays holds the request, which then refuses with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const from = await account();
        const to = await account();
        const car = `${from.id}-car`;
        await carOf(from, car);
        await server.query(
          "insert into vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, old_owner_stays, expires_at) values (?, ?, 'Camry', ?, ?, 'pending', true, floor(extract(epoch from clock_timestamp()))::bigint + 86400)",
          [`${car}-offer`, car, from.id, to.id]
        );
        const holder = await holding(
          `with accepted as (update vehicle_transfers set status = 'accepted' where id = ? returning vehicle_id), moved as (update vehicles set user_id = ? where id in (select vehicle_id from accepted) returning id) insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) select ?, id, ?, ?, 'co_owner', 'accepted' from moved`,
          [`${car}-offer`, to.id, `${car}-stays`, to.id, from.id]
        );
        const answer = scheduleAnswer(by, to)();
        try {
          await untilWaiting(watched(answer), holder.pid);
        } finally {
          await holder.release();
        }

        expect(await answer).toBe('409 has_shared_cars');
        await nothingScheduledFor(to.id);
      },
      TIMEOUT_MS
    );

    test(
      'a hand-over offered and accepted after the request began, leaving only a declined share, holds the request at the account row, which then refuses with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const { to, handOver } = await memberOfACarWithADeclinedShare();
        const holder = await holding(HAND_OVER, handOver);
        const answer = scheduleAnswer(by, to)();
        let waitingOn = '';
        try {
          waitingOn = await untilWaiting(watched(answer), holder.pid);
        } finally {
          await holder.release();
        }

        expect(waitingOn).toMatch(LOCKS_THE_ACCOUNT_ROW_FOR_UPDATE);
        expect(await answer).toBe('409 has_shared_cars');
        await nothingScheduledFor(to.id);
      },
      TIMEOUT_MS
    );

    test(
      'a hand-over that starts once the request holds its locks waits for the deadline write and lands after it',
      async () => {
        await account('admin');
        const by = await deleter();
        const { to, handOver } = await memberOfACarWithADeclinedShare();
        const pause = await holding('select 1 from sessions where user_id = ? for update', [to.id]);
        const answer = scheduleAnswer(by, to)();
        let handing: Awaited<ReturnType<typeof starting>> | undefined;
        let waiterOnTheRequest = 0;
        try {
          const request = await untilWaiter(watched(answer), pause.pid);
          handing = await starting(HAND_OVER, handOver);
          const waiter = await untilWaiter(watched(handing.ran), request.pid);
          waiterOnTheRequest = waiter.pid;
        } finally {
          await pause.release();
          await handing?.release();
        }

        expect(await answer).toBe('200 ok');
        expect(waiterOnTheRequest).toBe(handing?.pid ?? -1);
        const [row] = await server.query<{ due: unknown; owner: string }>(
          'select u.deletion_due_at as due, v.user_id as owner from users u, vehicles v where u.id = ? and v.id = ?',
          [to.id, handOver[1] ?? '']
        );
        expect(row?.due ?? null).not.toBeNull();
        expect(row?.owner).toBe(to.id);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted removal of the car’s only share holds the request, which then schedules',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        const car = `${owner.id}-car`;
        await carOf(owner, car);
        await server.query(SHARE, [`${owner.id}-share`, car, owner.id, sharee.id]);
        const holder = await holding('delete from vehicle_shares where id = ?', [
          `${owner.id}-share`,
        ]);
        const answer = scheduleAnswer(by, owner)();
        try {
          await untilWaiting(watched(answer), holder.pid);
        } finally {
          await holder.release();
        }

        expect(await answer).toBe('200 ok');
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted sign-out of the caller holds the request, which then refuses and schedules nothing',
      async () => {
        await account('admin');
        const by = await deleter();
        const target = await account();
        const statuses = await server.whileHolding(
          'delete from sessions where user_id = ?',
          [by.id],
          [schedule(by, target)]
        );
        expect(statuses).toEqual([401]);
        await nothingScheduledFor(target.id);
      },
      TIMEOUT_MS
    );

    test(
      'Sign out everywhere of the caller by the admin it deletes, once the request holds the account row, waits on the caller session and both finish without a deadlock',
      async () => {
        await account('admin');
        const by = await account('admin');
        const target = await account('admin');
        await server.query(
          'update sessions set last_seen_at = floor(extract(epoch from clock_timestamp()))::bigint where user_id = ?',
          [target.id]
        );
        const deadlocksBefore = await server.deadlocks();
        const pause = await holding('select 1 from sessions where user_id = ? for update', [
          target.id,
        ]);
        const answer = scheduleAnswer(by, target)();
        let signOut: Promise<number> | undefined;
        let signOutWaitedOn = '';
        try {
          const request = await untilWaiter(watched(answer), pause.pid);
          signOut = target
            .request('POST', `/api/v1/admin/users/${by.id}/sessions/end`)
            .then((res) => res.status);
          signOutWaitedOn = await untilWaiting(watched(signOut), request.pid);
        } finally {
          await pause.release();
        }

        expect(signOutWaitedOn).toContain('delete from "sessions"');
        expect(await answer).toBe('200 ok');
        expect(await signOut).toBe(200);
        expect(await server.deadlocks()).toBe(deadlocksBefore);
        expect(await sessionsOf(by.id)).toBe(0);
        const [row] = await server.query<{ due: unknown }>(
          'select deletion_due_at as due from users where id = ?',
          [target.id]
        );
        expect(row?.due ?? null).not.toBeNull();
      },
      TIMEOUT_MS
    );

    test(
      'an acceptance of a waiting offer that reaches the car move after the request holds the account row waits on it, and the request refuses with has_pending_hand_over',
      async () => {
        await account('admin');
        const by = await deleter();
        const from = await account();
        const to = await account();
        const car = `${from.id}-car`;
        await carOf(from, car);
        await server.query(SHARE, [`${car}-member`, car, from.id, to.id]);
        await server.query(
          "insert into vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, old_owner_stays, expires_at) values (?, ?, 'Camry', ?, ?, 'pending', true, floor(extract(epoch from clock_timestamp()))::bigint + 86400)",
          [`${car}-offer`, car, from.id, to.id]
        );
        const deadlocksBefore = await server.deadlocks();
        const pause = await holding('select 1 from sessions where user_id = ? for update', [to.id]);
        const answer = scheduleAnswer(by, to)();
        let accepting: Awaited<ReturnType<typeof starting>> | undefined;
        let acceptanceWaitedOn = '';
        try {
          const request = await untilWaiter(watched(answer), pause.pid);
          accepting = await starting(
            `with accepted as (update vehicle_transfers set status = 'accepted' where id = ? returning vehicle_id), moved as (update vehicles set user_id = ? where id in (select vehicle_id from accepted) returning id), dropped as (delete from vehicle_shares where vehicle_id in (select id from moved) and shared_with_id = ? returning id) insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) select ?, id, ?, ?, 'co_owner', 'accepted' from moved`,
            [`${car}-offer`, to.id, to.id, `${car}-stays`, to.id, from.id]
          );
          acceptanceWaitedOn = await untilWaiting(watched(accepting.ran), request.pid);
        } finally {
          await pause.release();
          await accepting?.release();
        }

        expect(acceptanceWaitedOn).toContain('update vehicles set user_id');
        expect(await answer).toBe('409 has_pending_hand_over');
        expect(await server.deadlocks()).toBe(deadlocksBefore);
        await nothingScheduledFor(to.id);
        const [moved] = await server.query<{ owner: string }>(
          'select user_id as owner from vehicles where id = ?',
          [car]
        );
        expect(moved?.owner).toBe(to.id);
      },
      TIMEOUT_MS
    );
  }
);
