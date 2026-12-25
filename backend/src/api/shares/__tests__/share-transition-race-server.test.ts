import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'share changes that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let sharee: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('race-owner');
      sharee = await server.signIn('race-sharee');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function pendingShare(level = 'viewer'): Promise<{ id: string; vehicleId: string }> {
      round++;
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Race',
        model: `Car ${round}`,
        year: 2020,
      });
      const vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: 'race-sharee@vroom.test',
        level,
      });
      expect(invite.status).toBeLessThan(300);
      const id = ((await invite.json()) as { data: { id: string } }).data.id;
      return { id, vehicleId };
    }

    async function shareState(id: string, vehicleId: string) {
      const [share] = await server.query<{ status: string }>(
        'select status from vehicle_shares where id = ?',
        [id]
      );
      const roles = await server.query(
        'select 1 from role_assignments where user_id = ? and scope_id = ?',
        ['race-sharee', vehicleId]
      );
      return { status: share?.status, hasRole: roles.length > 0 };
    }

    test(
      'two level changes at once: one wins, and the member keeps only the winning level',
      async () => {
        const { id, vehicleId } = await pendingShare('editor');
        expect((await sharee('POST', `/api/v1/shares/${id}/accept`)).status).toBe(200);
        const statuses = await server.raceOn('vehicle_shares', id, [
          () => owner('PUT', `/api/v1/shares/${id}`, { level: 'co_owner' }).then((r) => r.status),
          () => owner('PUT', `/api/v1/shares/${id}`, { level: 'viewer' }).then((r) => r.status),
        ]);
        expect([...statuses].sort()).toEqual([200, 409]);
        const [share] = await server.query<{ level: string }>(
          'select level from vehicle_shares where id = ?',
          [id]
        );
        const roles = await server.query<{ key: string }>(
          'select r.key from role_assignments a join roles r on r.id = a.role_id where a.user_id = ? and a.scope_id = ?',
          ['race-sharee', vehicleId]
        );
        expect(roles.map((role) => role.key)).toEqual([share?.level ?? '']);
      },
      TIMEOUT_MS
    );

    test(
      'an accept and a revoke at once: one wins, and access matches the final status',
      async () => {
        const { id, vehicleId } = await pendingShare();
        const statuses = await server.raceOn('vehicle_shares', id, [
          () => sharee('POST', `/api/v1/shares/${id}/accept`).then((r) => r.status),
          () => owner('DELETE', `/api/v1/shares/${id}`).then((r) => r.status),
        ]);
        expect([...statuses].sort()).toEqual([200, 409]);
        const state = await shareState(id, vehicleId);
        expect(state.hasRole).toBe(state.status === 'accepted');
      },
      TIMEOUT_MS
    );

    test(
      'two accepts at once: one succeeds and the other is told the share changed',
      async () => {
        const { id, vehicleId } = await pendingShare();
        const statuses = await server.raceOn('vehicle_shares', id, [
          () => sharee('POST', `/api/v1/shares/${id}/accept`).then((r) => r.status),
          () => sharee('POST', `/api/v1/shares/${id}/accept`).then((r) => r.status),
        ]);
        expect([...statuses].sort()).toEqual([200, 409]);
        expect(await shareState(id, vehicleId)).toEqual({ status: 'accepted', hasRole: true });
      },
      TIMEOUT_MS
    );

    test(
      'an accept while the car is deleted: both finish',
      async () => {
        const { id, vehicleId } = await pendingShare();
        const before = await server.deadlocks();
        const [deleted, accepted] = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [vehicleId],
          [
            () => owner('DELETE', `/api/v1/vehicles/${vehicleId}`).then((r) => r.status),
            async () => {
              await server.untilBlocked(1);
              return sharee('POST', `/api/v1/shares/${id}/accept`).then((r) => r.status);
            },
          ],
          0,
          2
        );
        expect(deleted).toBe(200);
        expect([404, 409]).toContain(accepted ?? 0);
        expect(await server.deadlocks()).toBe(before);
      },
      TIMEOUT_MS
    );
  }
);
