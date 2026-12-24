import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { openServerApp, SERVER_URL, type ServerApp } from '../postgres-server-app';

const TIMEOUT_MS = 30_000;
const FAILED_CASES = 3;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'the race harness after a failed case',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let vehicleId: string;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('harness-owner');
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Harness',
        model: 'Car',
        year: 2022,
      });
      expect(car.status).toBe(201);
      vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'a case that throws while its holder is open releases it, and the next case gets a connection and completes',
      async () => {
        for (let i = 0; i < FAILED_CASES; i++) {
          await expect(
            server.raceOn('vehicles', vehicleId, [
              () => {
                throw new Error('case failed');
              },
            ])
          ).rejects.toThrow('case failed');
          await expect(
            server.whileHolding(
              'select missing_column from vehicles where id = ? for update',
              [vehicleId],
              []
            )
          ).rejects.toThrow('missing_column');
        }

        const statuses = await server.raceOn('vehicles', vehicleId, [
          () => owner('PUT', `/api/v1/vehicles/${vehicleId}/archive`, {}).then((r) => r.status),
        ]);

        expect(statuses).toEqual([200]);
        expect(await server.lockWaiters()).toBe(0);
        const open = await server.query<{ n: number }>(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'"
        );
        expect(open[0]?.n).toBe(0);
      },
      TIMEOUT_MS
    );
  }
);
