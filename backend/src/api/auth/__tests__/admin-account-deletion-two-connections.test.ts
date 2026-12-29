import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const STAGGER_MS = 300;
const EXPIRY_WAIT_MS = 1500;
const ROLE_LOCK = "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))";
const UNDER_ROLE_LOCK = `with held as (${ROLE_LOCK})`;
const DENY_DELETE = `${UNDER_ROLE_LOCK} update permission_overrides set effect = 'deny' where user_id = ? and scope = 'server' and permission = 'server.users.delete' and exists (select 1 from held)`;

type Request = Awaited<ReturnType<ServerApp['signIn']>>;

interface Account {
  id: string;
  email: string;
  request: Request;
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'admin account deletion from two backend connections on a real Postgres server',
  () => {
    let server: ServerApp;
    let serial = 0;

    beforeAll(async () => {
      server = await openServerApp();
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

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

    async function carOf(owner: Account, carId: string): Promise<void> {
      await server.query(
        "insert into vehicles (id, user_id, make, model, year) values (?, ?, 'Toyota', 'Camry', 2022)",
        [carId, owner.id]
      );
    }

    const SHARE =
      "insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) values (?, ?, ?, ?, 'editor', 'accepted')";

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
      'an uncommitted share of the account’s car holds the request, which then refuses with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        await carOf(owner, `${owner.id}-car`);
        const answers = await server.whileHolding(
          SHARE,
          [`${owner.id}-share`, `${owner.id}-car`, owner.id, sharee.id],
          [scheduleAnswer(by, owner)]
        );
        expect(answers).toEqual(['409 has_shared_cars']);
        await nothingScheduledFor(owner.id);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted restore of a new car with its share holds the request, which then refuses with has_shared_cars',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        const answers = await server.whileHolding(
          `with car as (insert into vehicles (id, user_id, make, model, year) values (?, ?, 'Toyota', 'Camry', 2022) returning id) insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) select ?, id, ?, ?, 'editor', 'accepted' from car`,
          [`${owner.id}-restored`, owner.id, `${owner.id}-share`, owner.id, sharee.id],
          [scheduleAnswer(by, owner)]
        );
        expect(answers).toEqual(['409 has_shared_cars']);
        await nothingScheduledFor(owner.id);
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
        await carOf(from, `${from.id}-car`);
        const answers = await server.whileHolding(
          `with moved as (update vehicles set user_id = ? where id = ? returning id) insert into vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) select ?, id, ?, ?, 'co_owner', 'accepted' from moved`,
          [to.id, `${from.id}-car`, `${from.id}-stays`, to.id, from.id],
          [scheduleAnswer(by, to)]
        );
        expect(answers).toEqual(['409 has_shared_cars']);
        await nothingScheduledFor(to.id);
      },
      TIMEOUT_MS
    );

    test(
      'a caller session that expires while the request waits for its locks refuses and schedules nothing',
      async () => {
        await account('admin');
        const by = await deleter();
        const target = await account();
        const expireSoon = () =>
          server
            .query(
              'update sessions set expires_at = floor(extract(epoch from clock_timestamp()))::bigint + 1 where user_id = ?',
              [by.id]
            )
            .then(() => 0);
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          [target.id],
          [schedule(by, target), expireSoon],
          EXPIRY_WAIT_MS
        );
        expect(statuses).toEqual([401, 0]);
        await nothingScheduledFor(target.id);
      },
      TIMEOUT_MS
    );

    test(
      'an uncommitted revoke of the car’s last share holds the request, which then schedules',
      async () => {
        await account('admin');
        const by = await deleter();
        const owner = await account();
        const sharee = await account();
        await carOf(owner, `${owner.id}-car`);
        await server.query(SHARE, [`${owner.id}-share`, `${owner.id}-car`, owner.id, sharee.id]);
        const answers = await server.whileHolding(
          "update vehicle_shares set status = 'revoked' where id = ?",
          [`${owner.id}-share`],
          [scheduleAnswer(by, owner)]
        );
        expect(answers).toEqual(['200 ok']);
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
  }
);
