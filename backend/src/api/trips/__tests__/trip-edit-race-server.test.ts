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

    async function newCar(model: string): Promise<string> {
      const car = await owner('POST', '/api/v1/vehicles', { make: 'Trip', model, year: 2021 });
      expect(car.status).toBe(201);
      return ((await car.json()) as { data: { id: string } }).data.id;
    }

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn('trip-owner');
      expect((await owner('PUT', '/api/v1/settings', { locationEnabled: true })).status).toBe(200);
      vehicleId = await newCar('Car');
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

    let day = 1;

    async function trip(
      startOdometer: number,
      endOdometer: number,
      date?: string,
      car = vehicleId
    ) {
      day++;
      const res = await owner('POST', '/api/v1/trips', {
        vehicleId: car,
        startOdometer,
        endOdometer,
        tripDate: date ?? `2024-07-${String(day).padStart(2, '0')}T00:00:00.000Z`,
        purpose: 'business',
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    const stale = [
      { field: 'note', column: 'note', values: ['first note', 'second note'] },
      { field: 'purpose', column: 'purpose', values: ['personal', 'commute'] },
      { field: 'startLocation', column: 'start_location', values: ['Home', 'Work'] },
      {
        field: 'tripDate',
        column: 'trip_date',
        values: ['2024-05-01T00:00:00.000Z', '2024-05-02T00:00:00.000Z'],
      },
      { field: 'startLatitude', column: 'start_lat_e6::text', values: [52_500_000, 48_100_000] },
    ] as const;

    const UNMOVED_POINTS = { startLngE6: 13_400_000, endLatE6: 52_400_000, endLngE6: 13_300_000 };

    const isPointEdit = (field: string) => field === 'startLatitude';

    const editOf = (field: string, value: string | number) =>
      isPointEdit(field) ? { ...UNMOVED_POINTS, startLatE6: value } : { [field]: value };

    async function locateAMinuteAgo(id: string) {
      const located = await owner('PUT', `/api/v1/trips/${id}`, {
        ...UNMOVED_POINTS,
        startLatE6: 51_000_000,
      });
      expect(located.status).toBe(200);
      await server.query('update trips set updated_at = updated_at - 60 where id = ?', [id]);
    }

    for (const { field, column, values } of stale) {
      test(
        `two ${field} edits made from the same reading: one saves, the other is refused`,
        async () => {
          const base = 5000 + day * 1000;
          const id = await trip(base, base + 100, undefined, await newCar(`Stale ${field}`));
          if (isPointEdit(field)) await locateAMinuteAgo(id);
          const statuses = await server.raceOn(
            'trips',
            id,
            values.map(
              (value) => () =>
                owner('PUT', `/api/v1/trips/${id}`, editOf(field, value)).then((r) => r.status)
            ),
            0,
            2
          );
          expect([...statuses].sort()).toEqual([200, 409]);
          const [row] = await server.query<{ value: unknown }>(
            `select ${column} as value from trips where id = ?`,
            [id]
          );
          const winner = String(values[statuses.indexOf(200)]);
          if (column === 'trip_date') {
            const savedDay = new Date(Number(row?.value) * 1000).toISOString().slice(0, 10);
            expect(savedDay).toBe(winner.slice(0, 10));
          } else {
            expect(row?.value).toBe(winner);
          }
        },
        TIMEOUT_MS
      );
    }

    test(
      'an end odometer race keeps the linked reading on the saved trip end',
      async () => {
        const base = 5000 + day * 1000;
        const id = await trip(base, base + 100);
        const ends = [base + 200, base + 300];
        const statuses = await server.raceOn(
          'vehicles',
          vehicleId,
          ends.map(
            (endOdometer) => () =>
              owner('PUT', `/api/v1/trips/${id}`, { endOdometer }).then((r) => r.status)
          ),
          0,
          2
        );
        expect([...statuses].sort()).toEqual([200, 409]);
        const rows = await server.query<{ trip_end: number; reading: number }>(
          'select t.end_odometer::int as trip_end, o.odometer::int as reading from trips t join odometer_entries o on o.source_trip_id = t.id where t.id = ?',
          [id]
        );
        expect(rows).toEqual([
          { trip_end: ends[statuses.indexOf(200)] ?? 0, reading: ends[statuses.indexOf(200)] ?? 0 },
        ]);
      },
      TIMEOUT_MS
    );

    test(
      'a delete that waits on an edit cleans up the reading the edit left, not an older key',
      async () => {
        const date = '2024-08-01T00:00:00.000Z';
        const edited = await trip(90_000, 90_100, date);
        const sameDay = await trip(90_100, 90_100, date);
        const outcomes = await server.raceOn(
          'vehicles',
          vehicleId,
          [
            () =>
              owner('PUT', `/api/v1/trips/${edited}`, { endOdometer: 90_050 }).then(
                (r) => r.status
              ),
            () =>
              owner('DELETE', `/api/v1/trips/${edited}?keepOdometer=false`).then((r) => r.status),
          ],
          150,
          2
        );
        expect(outcomes).toEqual([200, 200]);
        const handed = await server.query<{ odometer: number }>(
          'select odometer::int as odometer from odometer_entries where source_trip_id = ?',
          [sameDay]
        );
        expect(handed.every((row) => row.odometer === 90_100)).toBe(true);
        const left = await server.query('select 1 from odometer_entries where source_trip_id = ?', [
          edited,
        ]);
        expect(left).toEqual([]);
      },
      TIMEOUT_MS
    );
  }
);
