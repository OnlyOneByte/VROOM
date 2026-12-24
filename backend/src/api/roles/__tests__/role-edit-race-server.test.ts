import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'vehicle role and override edits that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let vehicleId: string;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('role-owner');
      const member = await server.signIn('role-member');
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Role',
        model: 'Car',
        year: 2022,
      });
      vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: 'role-member@vroom.test',
        level: 'editor',
      });
      const shareId = ((await invite.json()) as { data: { id: string } }).data.id;
      expect((await member('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      "two saves of one role's permissions: both save and one set is kept whole",
      async () => {
        const created = await owner('POST', '/api/v1/roles', {
          scope: 'vehicle',
          name: 'Driver',
          permissions: ['vehicle.trip.write'],
        });
        expect(created.status).toBe(201);
        const id = ((await created.json()) as { data: { id: string } }).data.id;
        const first = ['vehicle.trip.write', 'vehicle.expense.write'];
        const second = ['vehicle.expense.write'];
        const statuses = await server.whileHolding(
          'select 1 from role_permissions where role_id = ? for update',
          [id],
          [first, second].map(
            (permissions) => () =>
              owner('PUT', `/api/v1/roles/${id}/permissions`, { permissions }).then((r) => r.status)
          )
        );
        expect(statuses).toEqual([200, 200]);
        const rows = await server.query<{ permission: string }>(
          'select permission from role_permissions where role_id = ? order by permission',
          [id]
        );
        const kept = rows.map((r) => r.permission);
        expect([[...first].sort(), [...second].sort()]).toContainEqual(kept);
      },
      TIMEOUT_MS
    );

    test(
      'two saves of the same new override: both save and one row is kept',
      async () => {
        const target = {
          userId: 'role-member',
          scope: 'vehicle',
          scopeId: vehicleId,
          permission: 'vehicle.trip.write',
        };
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          ['role-member'],
          (['allow', 'deny'] as const).map(
            (effect) => () =>
              owner('PUT', '/api/v1/overrides', { ...target, effect }).then((r) => r.status)
          )
        );
        expect(statuses).toEqual([200, 200]);
        const rows = await server.query<{ n: number }>(
          'select count(*)::int as n from permission_overrides where user_id = ?',
          ['role-member']
        );
        expect(rows[0]?.n).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      'two roles with one name made at once: one is made, the other is refused',
      async () => {
        const create = () =>
          owner('POST', '/api/v1/roles', {
            scope: 'vehicle',
            name: 'Twin',
            permissions: ['vehicle.trip.write'],
          }).then((r) => r.status);
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          ['role-owner'],
          [create, create],
          100
        );
        expect([...statuses].sort()).toEqual([201, 409]);
        const rows = await server.query("select id from roles where lower(name) = 'twin'");
        expect(rows.length).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      "saving a role's permissions while the role is deleted: both finish",
      async () => {
        const created = await owner('POST', '/api/v1/roles', {
          scope: 'vehicle',
          name: 'Short lived',
          permissions: ['vehicle.trip.write'],
        });
        expect(created.status).toBe(201);
        const id = ((await created.json()) as { data: { id: string } }).data.id;
        const statuses = await server.whileHolding(
          'select 1 from role_permissions where role_id = ? for update',
          [id],
          [
            () =>
              owner('PUT', `/api/v1/roles/${id}/permissions`, {
                permissions: ['vehicle.expense.write'],
              }).then((r) => r.status),
            () => owner('DELETE', `/api/v1/roles/${id}`).then((r) => r.status),
          ],
          150
        );
        expect(statuses).toEqual([200, 200]);
        const left = await server.query('select id from roles where id = ?', [id]);
        expect(left).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'two names the database folds together, made at once: never two in one library',
      async () => {
        const create = (name: string) => () =>
          owner('POST', '/api/v1/roles', {
            scope: 'vehicle',
            name,
            permissions: ['vehicle.trip.write'],
          }).then((r) => r.status);
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          ['role-owner'],
          [create('\u0130nfo'), create('info')],
          100
        );
        expect(statuses).toContain(201);
        const folded = await server.query(
          "select lower(name) from roles where owner_user_id = 'role-owner' group by lower(name) having count(*) > 1"
        );
        expect(folded).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'two clears of one override at once: one clears it, the other finds nothing',
      async () => {
        const target = {
          userId: 'role-member',
          scope: 'vehicle',
          scopeId: vehicleId,
          permission: 'vehicle.expense.write',
        };
        const saved = await owner('PUT', '/api/v1/overrides', { ...target, effect: 'deny' });
        expect(saved.status).toBe(200);
        const query = new URLSearchParams(target).toString();
        const clear = () => owner('DELETE', `/api/v1/overrides?${query}`).then((r) => r.status);
        const statuses = await server.whileHolding(
          'select 1 from permission_overrides where user_id = ? and permission = ? for update',
          [target.userId, target.permission],
          [clear, clear],
          100
        );
        expect([...statuses].sort()).toEqual([200, 404]);
        const left = await server.query(
          'select 1 from permission_overrides where user_id = ? and permission = ?',
          [target.userId, target.permission]
        );
        expect(left).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'someone with no say over a role is refused without queueing behind its key',
      async () => {
        const created = await owner('POST', '/api/v1/roles', {
          scope: 'vehicle',
          name: 'Guarded',
          permissions: ['vehicle.trip.write'],
        });
        const id = ((await created.json()) as { data: { id: string } }).data.id;
        const outsider = await server.signIn('role-outsider');
        let settled = false;
        const [outcome] = await server.whileHolding(
          'select pg_advisory_xact_lock(hashtextextended(?, 0))',
          [`role-permissions:${id}`],
          [
            async () => {
              const first = await Promise.race([
                outsider('DELETE', `/api/v1/roles/${id}`).then((r) => String(r.status)),
                server.untilBlocked(1, () => settled).then(() => 'queued'),
              ]);
              settled = true;
              return first;
            },
          ],
          0,
          0
        );
        expect(outcome).toBe('404');
        expect(await server.query('select id from roles where id = ?', [id])).toHaveLength(1);
      },
      TIMEOUT_MS
    );
  }
);

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'server override edits that overlap a loss of authority on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let admin: Awaited<ReturnType<ServerApp['signIn']>>;
    let manager: Awaited<ReturnType<ServerApp['signIn']>>;

    beforeAll(async () => {
      server = await openServerApp();
      admin = await server.signIn('authority-admin', 'admin');
      manager = await server.signIn('authority-manager', 'admin');
      await server.signIn('authority-target');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'an edit that waits while its author loses role management is refused',
      async () => {
        const statuses = await server.whileHolding(
          "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))",
          [],
          [
            () =>
              admin('PUT', '/api/v1/overrides', {
                userId: 'authority-manager',
                scope: 'server',
                permission: 'server.roles.manage',
                effect: 'deny',
              }).then((r) => r.status),
            () =>
              manager('PUT', '/api/v1/overrides', {
                userId: 'authority-target',
                scope: 'server',
                permission: 'server.roles.manage',
                effect: 'allow',
              }).then((r) => r.status),
          ],
          150,
          2
        );
        expect(statuses).toEqual([200, 403]);
        const granted = await server.query(
          "select 1 from permission_overrides where user_id = 'authority-target'"
        );
        expect(granted).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      "saving a server role's permissions while it is deleted: both finish under both keys",
      async () => {
        const created = await admin('POST', '/api/v1/roles', {
          scope: 'server',
          name: 'Race Auditor',
          permissions: [],
        });
        expect(created.status).toBe(201);
        const id = ((await created.json()) as { data: { id: string } }).data.id;
        const statuses = await server.whileHolding(
          "select pg_advisory_xact_lock(hashtextextended('role-managers', 0))",
          [],
          [
            () =>
              admin('PUT', `/api/v1/roles/${id}/permissions`, {
                permissions: ['server.roles.manage'],
              }).then((r) => r.status),
            () => admin('DELETE', `/api/v1/roles/${id}`).then((r) => r.status),
          ],
          150,
          2
        );
        expect(statuses).toEqual([200, 200]);
        expect(await server.query('select id from roles where id = ?', [id])).toEqual([]);
      },
      TIMEOUT_MS
    );
  }
);
