import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const MEMBER = 'money-member';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'share money settings that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let member: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('money-owner');
      member = await server.signIn(MEMBER);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function pendingShare(): Promise<{ id: string; vehicleId: string }> {
      round++;
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Money',
        model: `Pending ${round}`,
        year: 2020,
      });
      const vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: `${MEMBER}@vroom.test`,
        level: 'viewer',
      });
      return { id: ((await invite.json()) as { data: { id: string } }).data.id, vehicleId };
    }

    async function acceptedShare(): Promise<{ id: string; vehicleId: string }> {
      round++;
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Money',
        model: `Car ${round}`,
        year: 2020,
      });
      const vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: `${MEMBER}@vroom.test`,
        level: 'viewer',
      });
      const id = ((await invite.json()) as { data: { id: string } }).data.id;
      expect((await member('POST', `/api/v1/shares/${id}/accept`)).status).toBe(200);
      return { id, vehicleId };
    }

    function withMemberHeld<T>(runs: (() => Promise<T>)[]) {
      return server.whileHolding(
        'select 1 from users where id = ? for update',
        [MEMBER],
        runs,
        100
      );
    }

    async function overridesOn(vehicleId: string): Promise<number> {
      const rows = await server.query<{ n: number }>(
        'select count(*)::int as n from permission_overrides where user_id = ? and scope_id = ?',
        [MEMBER, vehicleId]
      );
      return rows[0]?.n ?? -1;
    }

    test(
      'showing money while the share is revoked leaves the removed member nothing',
      async () => {
        const { id, vehicleId } = await acceptedShare();
        const statuses = await withMemberHeld([
          () =>
            owner('PUT', `/api/v1/shares/${id}/financials`, { show: true }).then((r) => r.status),
          () => owner('DELETE', `/api/v1/shares/${id}`).then((r) => r.status),
        ]);
        expect(statuses[1]).toBe(200);
        expect([200, 409]).toContain(statuses[0]);
        expect(await overridesOn(vehicleId)).toBe(0);
      },
      TIMEOUT_MS
    );

    test(
      'two saves showing money at once both save',
      async () => {
        const { id, vehicleId } = await acceptedShare();
        const show = () =>
          owner('PUT', `/api/v1/shares/${id}/financials`, { show: true }).then((r) => r.status);
        expect(await withMemberHeld([show, show])).toEqual([200, 200]);
        expect(await overridesOn(vehicleId)).toBeGreaterThan(0);
      },
      TIMEOUT_MS
    );

    test(
      'showing money while the car is deleted: both finish',
      async () => {
        const { id, vehicleId } = await acceptedShare();
        const statuses = await server.whileHolding(
          'select 1 from vehicle_shares where id = ? for update',
          [id],
          [
            () =>
              owner('PUT', `/api/v1/shares/${id}/financials`, { show: true }).then((r) => r.status),
            () => owner('DELETE', `/api/v1/vehicles/${vehicleId}`).then((r) => r.status),
          ],
          150
        );
        expect(statuses).toEqual([200, 200]);
        expect(await overridesOn(vehicleId)).toBe(0);
      },
      TIMEOUT_MS
    );

    test(
      'accepting an invitation while the owner shows money on it grants the saved setting',
      async () => {
        const { id, vehicleId } = await pendingShare();
        const statuses = await server.whileHolding(
          'select 1 from vehicle_shares where id = ? for update',
          [id],
          [
            () =>
              owner('PUT', `/api/v1/shares/${id}/financials`, { show: true }).then((r) => r.status),
            () => member('POST', `/api/v1/shares/${id}/accept`).then((r) => r.status),
          ],
          150,
          2
        );
        expect(statuses).toEqual([200, 200]);
        expect(await overridesOn(vehicleId)).toBeGreaterThan(0);
      },
      TIMEOUT_MS
    );

    test(
      'showing money while the owner saves one of those overrides directly: both save',
      async () => {
        const { id, vehicleId } = await acceptedShare();
        const statuses = await withMemberHeld([
          () =>
            owner('PUT', `/api/v1/shares/${id}/financials`, { show: true }).then((r) => r.status),
          () =>
            owner('PUT', '/api/v1/overrides', {
              userId: MEMBER,
              scope: 'vehicle',
              scopeId: vehicleId,
              permission: 'vehicle.insurance.read',
              effect: 'allow',
            }).then((r) => r.status),
        ]);
        expect(statuses).toEqual([200, 200]);
        const rows = await server.query<{ n: number }>(
          "select count(*)::int as n from permission_overrides where user_id = ? and scope_id = ? and permission = 'vehicle.insurance.read'",
          [MEMBER, vehicleId]
        );
        expect(rows[0]?.n).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
