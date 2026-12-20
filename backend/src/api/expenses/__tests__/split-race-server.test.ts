import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'split expense edits that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    const cars: string[] = [];

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('split-owner');
      for (const model of ['A', 'B', 'C']) {
        const res = await owner('POST', '/api/v1/vehicles', { make: 'Split', model, year: 2021 });
        cars.push(((await res.json()) as { data: { id: string } }).data.id);
      }
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function split(vehicleIds: string[]) {
      const res = await owner('POST', '/api/v1/expenses/split', {
        splitConfig: { method: 'even', vehicleIds },
        category: 'maintenance',
        date: '2024-02-01T00:00:00.000Z',
        totalAmount: 30,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { data: { groupId: string; siblings: { id: string }[] } };
      return { groupId: body.data.groupId, legIds: body.data.siblings.map((leg) => leg.id) };
    }

    const legsOf = (groupId: string) =>
      server.query<{ vehicle_id: string }>(
        'select vehicle_id from expenses where group_id = ? order by vehicle_id',
        [groupId]
      );

    test(
      'two edits adding the same car at once leave one leg per car',
      async () => {
        const { groupId, legIds } = await split([cars[0] ?? '', cars[1] ?? '']);
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        const statuses = await server.raceOn('expenses', legIds, [
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
        ]);
        expect(statuses).toEqual([200, 200]);
        expect((await legsOf(groupId)).map((leg) => leg.vehicle_id)).toEqual([...cars].sort());
      },
      TIMEOUT_MS
    );

    test(
      'an edit and a delete at once leave no legs behind',
      async () => {
        const { groupId, legIds } = await split([cars[0] ?? '', cars[1] ?? '']);
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        await server.raceOn('expenses', legIds, [
          () => owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => r.status),
          () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
        ]);
        expect((await legsOf(groupId)).length).toBe(0);
      },
      TIMEOUT_MS
    );

    test(
      'a whole-split edit and a one-leg edit on the same car both land',
      async () => {
        const { groupId, legIds } = await split([cars[0] ?? '', cars[1] ?? '']);
        const [leg] = await server.query<{ id: string }>(
          'select id from expenses where group_id = ? and vehicle_id = ?',
          [groupId, cars[0] ?? '']
        );
        const body = { splitConfig: { method: 'even', vehicleIds: cars }, totalAmount: 30 };
        const statuses = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [cars[0] ?? ''],
          [
            () =>
              owner('PUT', `/api/v1/expenses/${leg?.id}`, { mileage: 12345 }).then((r) => r.status),
            () => owner('PUT', `/api/v1/expenses/split/${groupId}`, body).then((r) => r.status),
          ],
          150
        );
        expect(statuses).toEqual([200, 200]);
        expect(legIds.length).toBe(2);
        expect((await legsOf(groupId)).map((row) => row.vehicle_id)).toEqual([...cars].sort());
      },
      TIMEOUT_MS
    );
  }
);
