import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { positionalPlaceholders, type SqlParam } from '../../../test-helpers/test-sql';
import { completeAcceptance, planAcceptance } from '../../transfers/accept';
import { purgeAccount } from '../deletion-purge';

const TIMEOUT_MS = 30_000;
const BLOCKED_WITHIN_MS = 10_000;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

const GRACE_OVER =
  'update users set deletion_requested_at = ?, deletion_due_at = ? where id = ? returning id';

const SHARE =
  "insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) values (?, ?, ?, ?, 'editor', 'accepted')";

const OFFER =
  "insert into vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, old_owner_stays, expires_at) values (?, ?, 'Camry', ?, ?, 'pending', false, floor(extract(epoch from clock_timestamp()))::bigint + 86400)";

const ACCEPTED_BEHIND_THE_ROUTE = `with offer as (insert into vehicle_transfers (id, vehicle_id, vehicle_name, from_user_id, to_user_id, status, old_owner_stays, expires_at, decided_at) values (?, ?, 'Camry', ?, ?, 'accepted', false, floor(extract(epoch from clock_timestamp()))::bigint + 86400, floor(extract(epoch from clock_timestamp()))::bigint) returning vehicle_id), moved as (update vehicles set user_id = ? where id in (select vehicle_id from offer) returning id), dropped as (delete from vehicle_shares where vehicle_id in (select id from moved) and shared_with_id = ? returning id) update vehicle_shares set owner_id = ? where vehicle_id in (select id from moved) and shared_with_id <> ?`;

const ADMIN_SCHEDULE_LOCKS_ACCOUNT_ROWS =
  /^with "locked_0" as \(select 1 from "vehicles" where "vehicles"\."user_id" = \$1 order by "vehicles"\."id" for update\), .*"locked_\d+" as \(select 1 from "users" where "users"\."id" = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for update\), .*"locked_\d+" as \(select 1 from "sessions" where "sessions"\."user_id" = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for update\)/s;

const SIGN_OUT_LOCKS_ACCOUNT_ROWS =
  /^with "locked_0" as \(select 1 from "users" where "users"\."id" = \$1 for key share\), "locked_1" as \(select 1 from "users" where "users"\."id" = \$2 and \(select count\(\*\) from "locked_0"\) >= 0 for key share\) select /;

const SIGN_OUT_ENDS_SESSIONS =
  /^delete from "sessions" where "sessions"\."user_id" = \$1 returning /;

const SELF_SCHEDULE_LOCKS_ACCOUNT_ROW =
  /^with "locked_0" as \(select 1 from \(select pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)\) as held for no key update\), "locked_1" as \(select 1 from "users" where "users"\."id" = \$2 and \(select count\(\*\) from "locked_0"\) >= 0 for no key update\) select /;

const SELF_SCHEDULE_WRITES =
  /^with s as \(select 1 from "sessions" where "sessions"\."id" = \$1\), r as \(update "users" set "deletion_requested_at" = /;

const ACCEPT_LOCKS_RECIPIENT =
  /^with "locked_0" as \(select 1 from user_preferences where user_id in \(\$1, \$2\) for key share\), .*"locked_\d+" as \(select 1 from users where id = \$\d+ and \(select count\(\*\) from "locked_\d+"\) >= 0 for share\) select /s;

const ACCEPT_MOVES =
  /^with acc as \(update vehicle_transfers set status = 'accepted', decided_at = /;

const PURGE_LOCKS_SHARES =
  /^with "locked_0" as \(select 1 from "vehicle_shares" where \("vehicle_shares"\."owner_id" = \$1 or "vehicle_shares"\."shared_with_id" = \$2\) order by "vehicle_shares"\."id" for share\) select /;

const PURGE_LOCKS_SESSIONS =
  /^with "locked_0" as \(select 1 from "sessions" where "sessions"\."user_id" = \$1 order by "sessions"\."id" for update\) select /;

const HANDS_OVER_BEHIND_THE_ROUTE = /^with offer as \(insert into vehicle_transfers /;

type Request = Awaited<ReturnType<ServerApp['signIn']>>;

interface Account {
  id: string;
  email: string;
  request: Request;
}

interface Hold {
  pid: number;
  ran: Promise<void>;
  release(): Promise<void>;
}

interface Watched {
  settled: boolean;
}

interface Offered {
  from: Account;
  to: Account;
  car: string;
  transfer: string;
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

const nowSecond = () => Math.floor(Date.now() / 1000);

async function answerOf(res: Response): Promise<string> {
  const body = (await res.json()) as { error?: { code: string } };
  return `${res.status} ${body.error?.code ?? 'ok'}`;
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'account deletion against hand-overs and Sign out everywhere from two backend connections on a real Postgres server',
  () => {
    let server: ServerApp;
    let holders: InstanceType<typeof Bun.SQL>;
    let serial = 0;

    beforeAll(async () => {
      server = await openServerApp();
      const [row] = await server.query<{ name: string }>('select current_database() as name');
      holders = new Bun.SQL(databaseUrl(SERVER_URL ?? '', row?.name ?? ''), { max: 3 });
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
      const id = `two-conn-hand-over-${++serial}`;
      const request = await server.signIn(id, role);
      await server.query('update sessions set last_seen_at = ? where user_id = ?', [
        nowSecond(),
        id,
      ]);
      return { id, email: `${id}@vroom.test`, request };
    }

    async function deleter(): Promise<Account> {
      const actor = await account();
      await server.query(
        "insert into permission_overrides (id, user_id, scope, scope_id, permission, effect) values (?, ?, 'server', null, 'server.users.delete', 'allow')",
        [`${actor.id}-allow-delete`, actor.id]
      );
      return actor;
    }

    async function sharedWith(to: Account): Promise<{ from: Account; car: string }> {
      const from = await account();
      const car = `${from.id}-car`;
      await server.query(
        "insert into vehicles (id, user_id, make, model, year) values (?, ?, 'Toyota', 'Camry', 2022)",
        [car, from.id]
      );
      await server.query(SHARE, [`${car}-share`, car, from.id, to.id]);
      return { from, car };
    }

    async function offered(): Promise<Offered> {
      await account('admin');
      const to = await account();
      const { from, car } = await sharedWith(to);
      const transfer = `${car}-offer`;
      await server.query(OFFER, [transfer, car, from.id, to.id]);
      return { from, to, car, transfer };
    }

    function accept(offer: Offered): Promise<string> {
      return offer.to.request('POST', `/api/v1/transfers/${offer.transfer}/accept`).then(answerOf);
    }

    function scheduleByAdmin(by: Account, target: Account): Promise<string> {
      return by
        .request('POST', `/api/v1/admin/users/${target.id}/deletion`, { confirm: target.email })
        .then(answerOf);
    }

    function scheduleOwn(account: Account): Promise<string> {
      return account.request('POST', '/api/v1/auth/deletion', { confirm: 'DELETE' }).then(answerOf);
    }

    function signOutEverywhere(by: Account, target: Account): Promise<string> {
      return by
        .request('POST', `/api/v1/admin/users/${target.id}/sessions/end`)
        .then(async (res) => {
          const body = (await res.json()) as { data?: { ended: number } };
          return `${res.status} ${body.data?.ended ?? 'none'}`;
        });
    }

    function graceOver(userId: string): SqlParam[] {
      const due = nowSecond() - 60;
      return [due - WEEK_SECONDS, due, userId];
    }

    async function starting(statement: string, params: readonly SqlParam[]): Promise<Hold> {
      const holder = await holders.reserve();
      await holder.unsafe('BEGIN');
      const [row] = (await holder.unsafe('select pg_backend_pid() as pid')) as { pid: number }[];
      const ran = holder
        .unsafe(positionalPlaceholders(statement), [...params])
        .then(() => undefined);
      ran.catch(() => undefined);
      return {
        pid: Number(row?.pid),
        ran,
        release: async () => {
          try {
            const ok = await ran.then(
              () => true,
              () => false
            );
            await holder.unsafe(ok ? 'COMMIT' : 'ROLLBACK');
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

    async function untilWaiter(
      request: Watched,
      blocker: number,
      statement: RegExp
    ): Promise<number> {
      const deadline = performance.now() + BLOCKED_WITHIN_MS;
      const seen = new Set<string>();
      for (;;) {
        const waiters = await server.query<{ pid: number; query: string }>(
          'select pid, query from pg_stat_activity where datname = current_database() and ?::int = any(pg_blocking_pids(pid))',
          [blocker]
        );
        const waiter = waiters.find((row) => statement.test(row.query.trimStart()));
        if (waiter) return Number(waiter.pid);
        for (const row of waiters) seen.add(row.query.slice(0, 200));
        const others = [...seen].join(' | ') || 'none';
        if (request.settled) {
          throw new Error(`It finished without waiting on the lock; waiting: ${others}`);
        }
        if (performance.now() > deadline) {
          throw new Error(`It never waited on the lock; waiting: ${others}`);
        }
      }
    }

    async function ownerOf(car: string): Promise<string | null> {
      const [row] = await server.query<{ owner: string }>(
        'select user_id as owner from vehicles where id = ?',
        [car]
      );
      return row?.owner ?? null;
    }

    async function transferStatus(id: string): Promise<string | null> {
      const [row] = await server.query<{ status: string }>(
        'select status from vehicle_transfers where id = ?',
        [id]
      );
      return row?.status ?? null;
    }

    async function dueAt(userId: string): Promise<number | null> {
      const [row] = await server.query<{ due: number | string | null }>(
        'select deletion_due_at as due from users where id = ?',
        [userId]
      );
      return row?.due == null ? null : Number(row.due);
    }

    async function sessionsOf(userId: string): Promise<number> {
      const [row] = await server.query<{ n: number }>(
        'select count(*)::int as n from sessions where user_id = ?',
        [userId]
      );
      return row?.n ?? 0;
    }

    async function deletedRows(userId: string): Promise<unknown[]> {
      return server.query(
        "select id from audit_events where target_id = ? and action = 'account.deleted'",
        [userId]
      );
    }

    async function acceptedBeforeTheDeadline(offer: Offered): Promise<void> {
      const [row] = await server.query<{ ok: boolean }>(
        'select t.decided_at <= u.deletion_requested_at as ok from vehicle_transfers t, users u where t.id = ? and u.id = ?',
        [offer.transfer, offer.to.id]
      );
      expect(row?.ok).toBe(true);
    }

    describe('Sign out everywhere against an admin deletion', () => {
      test(
        'an admin deletion that holds the account rows makes Sign out everywhere of its caller wait, then both finish without a deadlock',
        async () => {
          const caller = await account('admin');
          const target = await account('admin');
          const deadlocksBefore = await server.deadlocks();
          const pause = await holding('select 1 from sessions where user_id = ? for update', [
            target.id,
          ]);
          const scheduled = scheduleByAdmin(caller, target);
          let signedOut: Promise<string> | undefined;
          try {
            const schedulePid = await untilWaiter(
              watched(scheduled),
              pause.pid,
              ADMIN_SCHEDULE_LOCKS_ACCOUNT_ROWS
            );
            signedOut = signOutEverywhere(target, caller);
            await untilWaiter(watched(signedOut), schedulePid, SIGN_OUT_LOCKS_ACCOUNT_ROWS);
          } finally {
            await pause.release();
          }

          expect(await scheduled).toBe('200 ok');
          expect(await signedOut).toBe('200 1');
          expect(await dueAt(target.id)).not.toBeNull();
          expect(await sessionsOf(caller.id)).toBe(0);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );

      test(
        'Sign out everywhere of the caller that holds the account rows makes the admin deletion wait, which then refuses the signed-out caller without a deadlock',
        async () => {
          const caller = await account('admin');
          const target = await account('admin');
          const deadlocksBefore = await server.deadlocks();
          const pause = await holding('select 1 from sessions where user_id = ? for update', [
            caller.id,
          ]);
          const signedOut = signOutEverywhere(target, caller);
          let scheduled: Promise<string> | undefined;
          try {
            const signOutPid = await untilWaiter(
              watched(signedOut),
              pause.pid,
              SIGN_OUT_ENDS_SESSIONS
            );
            scheduled = scheduleByAdmin(caller, target);
            await untilWaiter(watched(scheduled), signOutPid, ADMIN_SCHEDULE_LOCKS_ACCOUNT_ROWS);
          } finally {
            await pause.release();
          }

          expect(await signedOut).toBe('200 1');
          expect(await scheduled).toBe('401 AuthenticationError');
          expect(await dueAt(target.id)).toBeNull();
          expect(await sessionsOf(target.id)).toBe(1);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );
    });

    describe('accepting a hand-over against scheduling the recipient for deletion', () => {
      const schedules = {
        admin: {
          schedule: async (offer: Offered) => scheduleByAdmin(await deleter(), offer.to),
          endingSessions: ADMIN_SCHEDULE_LOCKS_ACCOUNT_ROWS,
          lockingAccount: ADMIN_SCHEDULE_LOCKS_ACCOUNT_ROWS,
        },
        'self-service': {
          schedule: async (offer: Offered) => scheduleOwn(offer.to),
          endingSessions: SELF_SCHEDULE_WRITES,
          lockingAccount: SELF_SCHEDULE_LOCKS_ACCOUNT_ROW,
        },
      };

      for (const [path, { schedule, endingSessions, lockingAccount }] of Object.entries(
        schedules
      )) {
        test(
          `a ${path} schedule that holds the account row makes the acceptance wait, which is then refused with account_pending_deletion`,
          async () => {
            const offer = await offered();
            const pause = await holding('select 1 from sessions where user_id = ? for update', [
              offer.to.id,
            ]);
            const scheduled = schedule(offer);
            let accepted: Promise<string> | undefined;
            try {
              const schedulePid = await untilWaiter(watched(scheduled), pause.pid, endingSessions);
              accepted = accept(offer);
              await untilWaiter(watched(accepted), schedulePid, ACCEPT_LOCKS_RECIPIENT);
            } finally {
              await pause.release();
            }

            expect(await scheduled).toBe('200 ok');
            expect(await accepted).toBe('409 account_pending_deletion');
            expect(await ownerOf(offer.car)).toBe(offer.from.id);
            expect(await transferStatus(offer.transfer)).toBe('pending');
          },
          TIMEOUT_MS
        );

        test(
          `an acceptance that holds the account row makes a ${path} schedule wait, which then follows the usual rules for a car owned before the deadline`,
          async () => {
            const offer = await offered();
            const pause = await holding('select 1 from users where id = ? for update', [
              offer.from.id,
            ]);
            const accepted = accept(offer);
            let scheduled: Promise<string> | undefined;
            try {
              const acceptPid = await untilWaiter(watched(accepted), pause.pid, ACCEPT_MOVES);
              scheduled = schedule(offer);
              await untilWaiter(watched(scheduled), acceptPid, lockingAccount);
            } finally {
              await pause.release();
            }

            expect(await accepted).toBe('200 ok');
            expect(await scheduled).toBe('200 ok');
            expect(await ownerOf(offer.car)).toBe(offer.to.id);
            await acceptedBeforeTheDeadline(offer);
          },
          TIMEOUT_MS
        );
      }
    });

    describe('an acceptance in flight when the grace ends, against the purge', () => {
      test(
        'an acceptance that holds the car, the offer and the shares makes the purge wait, is refused with account_pending_deletion, and the purge then goes ahead without the car',
        async () => {
          const offer = await offered();
          const deadlocksBefore = await server.deadlocks();
          const grace = await holding(GRACE_OVER, graceOver(offer.to.id));
          const accepted = accept(offer);
          let purge: Promise<string> | undefined;
          try {
            const acceptPid = await untilWaiter(
              watched(accepted),
              grace.pid,
              ACCEPT_LOCKS_RECIPIENT
            );
            purge = purgeAccount(offer.to.id);
            await untilWaiter(watched(purge), acceptPid, PURGE_LOCKS_SHARES);
          } finally {
            await grace.release();
          }

          expect(await accepted).toBe('409 account_pending_deletion');
          expect(await purge).toBe('purged');
          expect(await ownerOf(offer.car)).toBe(offer.from.id);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );

      test(
        'an acceptance while the purge holds the account is refused with account_pending_deletion, and the purge then goes ahead without the car',
        async () => {
          const offer = await offered();
          await server.query(GRACE_OVER, graceOver(offer.to.id));
          const pause = await holding('select 1 from sessions where user_id = ? for update', [
            offer.to.id,
          ]);
          const purge = purgeAccount(offer.to.id);
          let accepted = '';
          try {
            await untilWaiter(watched(purge), pause.pid, PURGE_LOCKS_SESSIONS);
            accepted = await accept(offer);
          } finally {
            await pause.release();
          }

          expect(accepted).toBe('409 account_pending_deletion');
          expect(await purge).toBe('purged');
          expect(await ownerOf(offer.car)).toBe(offer.from.id);
        },
        TIMEOUT_MS
      );

      test(
        'an acceptance planned before the grace ended whose move runs after the purge won is refused and leaves the car with its sender',
        async () => {
          const offer = await offered();
          const db = appContext().asyncDb;
          const plan = await planAcceptance(db, offer.transfer, offer.to.id);
          await server.query(GRACE_OVER, graceOver(offer.to.id));
          const deadlocksBefore = await server.deadlocks();
          const pause = await holding('select 1 from sessions where user_id = ? for update', [
            offer.to.id,
          ]);
          const purge = purgeAccount(offer.to.id);
          try {
            await untilWaiter(watched(purge), pause.pid, PURGE_LOCKS_SESSIONS);
          } finally {
            await pause.release();
          }
          expect(await purge).toBe('purged');

          await expect(completeAcceptance(db, plan, offer.to.id)).rejects.toMatchObject({
            statusCode: 409,
            code: 'ConflictError',
          });
          expect(await ownerOf(offer.car)).toBe(offer.from.id);
          expect(await deletedRows(offer.to.id)).toHaveLength(1);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );

      async function leaverWithASharedCar(): Promise<{
        to: Account;
        car: string;
        handOver: SqlParam[];
      }> {
        await account('admin');
        const to = await account();
        const { from, car } = await sharedWith(to);
        await server.query(GRACE_OVER, graceOver(to.id));
        return {
          to,
          car,
          handOver: [`${car}-accepted`, car, from.id, to.id, to.id, to.id, to.id, to.id],
        };
      }

      test(
        'an acceptance that reached the database past the route and commits while the purge waits leaves the car and the account, and the purge refuses as shared',
        async () => {
          const { to, car, handOver } = await leaverWithASharedCar();
          const deadlocksBefore = await server.deadlocks();
          const handing = await holding(ACCEPTED_BEHIND_THE_ROUTE, handOver);
          let purge: Promise<string> | undefined;
          try {
            purge = purgeAccount(to.id);
            await untilWaiter(watched(purge), handing.pid, PURGE_LOCKS_SHARES);
          } finally {
            await handing.release();
          }

          expect(await purge).toBe('shared');
          expect(await ownerOf(car)).toBe(to.id);
          expect(await dueAt(to.id)).not.toBeNull();
          expect(await deletedRows(to.id)).toEqual([]);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );

      test(
        'an acceptance past the route that starts while the purge holds the account waits for it, then moves nothing, and the purge goes ahead without the car',
        async () => {
          const { to, car, handOver } = await leaverWithASharedCar();
          const from = handOver[2] as string;
          const deadlocksBefore = await server.deadlocks();
          const pause = await holding('select 1 from sessions where user_id = ? for update', [
            to.id,
          ]);
          const purge = purgeAccount(to.id);
          let handing: Hold | undefined;
          try {
            const purgePid = await untilWaiter(watched(purge), pause.pid, PURGE_LOCKS_SESSIONS);
            handing = await starting(ACCEPTED_BEHIND_THE_ROUTE, handOver);
            await untilWaiter(watched(handing.ran), purgePid, HANDS_OVER_BEHIND_THE_ROUTE);
          } finally {
            await pause.release();
          }

          expect(await purge).toBe('purged');
          await expect(handing?.ran).rejects.toThrow();
          await handing?.release();
          expect(await ownerOf(car)).toBe(from);
          expect(await server.deadlocks()).toBe(deadlocksBefore);
        },
        TIMEOUT_MS
      );
    });
  }
);
