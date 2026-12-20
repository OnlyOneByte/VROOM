import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'trip edits that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let vehicleId: string;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('trip-owner');
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Trip',
        model: 'Car',
        year: 2021,
      });
      vehicleId = ((await car.json()) as { data: { id: string } }).data.id;
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'two edits of one trip made from the same reading: one saves, the other is refused',
      async () => {
        const created = await owner('POST', '/api/v1/trips', {
          vehicleId,
          startOdometer: 1000,
          endOdometer: 1100,
          tripDate: '2024-06-01T00:00:00.000Z',
          purpose: 'business',
        });
        expect(created.status).toBe(201);
        const id = ((await created.json()) as { data: { id: string } }).data.id;
        const statuses = await server.raceOn('trips', id, [
          () => owner('PUT', `/api/v1/trips/${id}`, { endOdometer: 1200 }).then((r) => r.status),
          () => owner('PUT', `/api/v1/trips/${id}`, { endOdometer: 1300 }).then((r) => r.status),
        ]);
        expect([...statuses].sort()).toEqual([200, 409]);
        const entries = await server.query<{ n: number }>(
          'select count(*)::int as n from odometer_entries where source_trip_id = ?',
          [id]
        );
        expect(entries[0]?.n).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
