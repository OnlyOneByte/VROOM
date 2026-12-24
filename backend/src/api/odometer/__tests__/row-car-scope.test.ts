import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import { oneStatementTrip } from '../../trips/service';

let ctx: TestApp;
let editor: Invitee;
let sharedCar: string;
let privateCar: string;
let readingId: string;
let tripId: string;
let linkedReadingId: string;

const NY = 'America/New_York';

async function created(path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

beforeEach(async () => {
  ctx = await createTestApp();
  sharedCar = await seedVehicle(ctx, { nickname: 'shared', extra: { initialMileage: 1_000 } });
  privateCar = await seedVehicle(ctx, { nickname: 'private', extra: { initialMileage: 1_000 } });
  editor = await createInvitee(ctx, 'scope-editor');
  await editor.acceptShare(sharedCar, 'editor');
  const sharing = await ctx.authed('PUT', `/api/v1/vehicles/${sharedCar}/car-share`, {
    enabled: true,
  });
  expect(sharing.status).toBe(200);
  readingId = await created(`/api/v1/odometer/${sharedCar}`, {
    odometer: 3_000,
    recordedAt: '2025-01-10T12:00:00.000Z',
    timeZone: NY,
  });
  tripId = await created('/api/v1/trips', {
    vehicleId: sharedCar,
    startOdometer: 3_000,
    endOdometer: 3_200,
    purpose: 'business',
    tripDate: '2025-01-12T12:00:00.000Z',
    timeZone: NY,
  });
  linkedReadingId = (
    (await ctx.sql.get('SELECT id FROM odometer_entries WHERE source_trip_id = ?', [tripId])) as {
      id: string;
    }
  ).id;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Loader = { findById(id: string): Promise<unknown> };

function movedToThePrivateCarAfterTheRead(loader: Loader, table: string): { mockRestore(): void } {
  const real = loader.findById.bind(loader);
  const spy = spyOn(loader, 'findById').mockImplementation(async (id: string) => {
    spy.mockRestore();
    const seen = await real(id);
    await ctx.sql.run(`UPDATE ${table} SET vehicle_id = ? WHERE id = ?`, [privateCar, id]);
    return seen;
  });
  return spy;
}

const writes = [
  {
    name: 'PUT /odometer/:id',
    table: 'odometer_entries',
    id: () => readingId,
    send: () => editor.request('PUT', `/api/v1/odometer/${readingId}`, { note: 'moved' }),
    loader: () => repos().odometer as Loader,
    fallback: () => [spyOn(repos().odometer, 'updateInOneStatement').mockResolvedValue(null)],
  },
  {
    name: 'DELETE /odometer/:id',
    table: 'odometer_entries',
    id: () => readingId,
    send: () => editor.request('DELETE', `/api/v1/odometer/${readingId}`),
    loader: () => repos().odometer as Loader,
    fallback: () => [spyOn(repos().odometer, 'deleteInOneStatement').mockResolvedValue(null)],
  },
  {
    name: 'PUT /trips/:id',
    table: 'trips',
    id: () => tripId,
    send: () => editor.request('PUT', `/api/v1/trips/${tripId}`, { note: 'moved' }),
    loader: () => repos().trips as Loader,
    fallback: () => [spyOn(oneStatementTrip, 'update').mockResolvedValue(null)],
  },
  {
    name: 'DELETE /trips/:id',
    table: 'trips',
    id: () => tripId,
    send: () =>
      editor.request(
        'DELETE',
        `/api/v1/trips/${tripId}?keepOdometer=false&timeZone=${encodeURIComponent(NY)}`
      ),
    loader: () => repos().trips as Loader,
    fallback: () => [spyOn(oneStatementTrip, 'delete').mockResolvedValue(null)],
  },
];

const paths = [
  { name: 'one-statement path', spies: (): { mockRestore(): void }[] => [] },
  { name: 'locked fallback', spies: (write: (typeof writes)[number]) => write.fallback() },
];

async function rowState(table: string, id: string): Promise<unknown> {
  return ctx.sql.get(`SELECT vehicle_id, note FROM ${table} WHERE id = ?`, [id]);
}

describe('a write authorized on one car never changes a row that moved to another car', () => {
  for (const write of writes) {
    for (const path of paths) {
      test(`${write.name} on the ${path.name} refuses the moved row`, async () => {
        const active = [
          ...path.spies(write),
          movedToThePrivateCarAfterTheRead(write.loader(), write.table),
        ];
        let status: number;
        try {
          status = (await write.send()).status;
        } finally {
          for (const spy of active) spy.mockRestore();
        }

        expect(status).toBeGreaterThanOrEqual(400);
        expect(await rowState(write.table, write.id())).toEqual({
          vehicle_id: privateCar,
          note: null,
        });
        expect(await rowState('odometer_entries', linkedReadingId)).toMatchObject({
          vehicle_id: sharedCar,
        });
      });
    }
  }
});

const CHILD_ROW_LOCKS = [
  { write: 'PUT /odometer/:id', table: 'odometer_entries' },
  { write: 'PUT /trips/:id', table: 'trips' },
];

function scopedRowLock(table: string): RegExp {
  const p = ON_POSTGRES ? (n: number) => `\\$${n}` : () => '\\?';
  const lock = ON_POSTGRES ? ' for update' : '';
  return new RegExp(
    `^select .* from "${table}" where \\("${table}"\\."id" = ${p(1)} and "${table}"\\."vehicle_id" = ${p(2)} and "${table}"\\."user_id" = ${p(3)}\\)${lock}$`
  );
}

describe('a PUT fallback locks a child row only where it sits on the car it locked and authorized', () => {
  for (const { write: name, table } of CHILD_ROW_LOCKS) {
    test(`${name} takes its row lock with the car and owner in the locking select`, async () => {
      const write = writes.find((candidate) => candidate.name === name);
      if (!write) throw new Error(`no write ${name}`);
      const active = [
        ...write.fallback(),
        movedToThePrivateCarAfterTheRead(write.loader(), write.table),
      ];
      let trace: Awaited<ReturnType<typeof traceRequest>>;
      try {
        trace = await traceRequest(write.send, false);
      } finally {
        for (const spy of active) spy.mockRestore();
      }

      expect(trace.status, trace.sql.join('\n')).toBe(409);
      const begin = trace.sql.findIndex((text) => /^begin\b/i.test(text));
      const rowReads = trace.sql
        .slice(begin + 1)
        .filter((text) => text.startsWith('select') && text.includes(`from "${table}"`));
      expect(rowReads[0], trace.sql.join('\n')).toMatch(scopedRowLock(table));
      expect(rowReads.slice(1).some((text) => text.includes(' for '))).toBe(false);
      expect(await rowState(write.table, write.id())).toEqual({
        vehicle_id: privateCar,
        note: null,
      });
    });
  }
});

const tripPaths = [
  { name: 'one-statement path', spies: (): { mockRestore(): void }[] => [] },
  {
    name: 'locked fallback',
    spies: () => [
      spyOn(oneStatementTrip, 'update').mockResolvedValue(null),
      spyOn(oneStatementTrip, 'delete').mockResolvedValue(null),
    ],
  },
];

async function withSpies<T>(spies: { mockRestore(): void }[], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

async function tripDriver(): Promise<string | null> {
  return (
    (await ctx.sql.get('SELECT driver_id AS v FROM trips WHERE id = ?', [tripId])) as {
      v: string | null;
    }
  ).v;
}

describe("a trip write leaves another car's rows that point at the trip alone", () => {
  for (const path of tripPaths) {
    test(`a driver change on the ${path.name} keeps the other car's reading`, async () => {
      const before = await tripDriver();
      await ctx.sql.run(
        `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, source_trip_id, driver_id)
         VALUES ('elsewhere-reading', ?, ?, 9000, 1736683200, ?, ?)`,
        [privateCar, ctx.user.id, tripId, before]
      );
      const relief = await created(`/api/v1/vehicles/${sharedCar}/drivers`, { name: 'Relief' });

      const res = await withSpies(path.spies(), () =>
        ctx.authed('PUT', `/api/v1/trips/${tripId}`, { driverId: relief })
      );

      expect(res.status, await res.text()).toBe(200);
      expect(
        await ctx.sql.all(
          'SELECT id, driver_id FROM odometer_entries WHERE source_trip_id = ? ORDER BY id',
          [tripId]
        )
      ).toEqual(
        [
          { id: 'elsewhere-reading', driver_id: before },
          { id: linkedReadingId, driver_id: relief },
        ].sort((a, b) => a.id.localeCompare(b.id))
      );
    });

    test(`a delete on the ${path.name} keeps the other car's check-in`, async () => {
      for (const [id, car] of [
        ['here-checkin', sharedCar],
        ['elsewhere-checkin', privateCar],
      ]) {
        await ctx.sql.run(
          `INSERT INTO trip_checkins (id, vehicle_id, user_id, trip_id, recorded_at, lat_e6, lng_e6, loc_precision, kind)
           VALUES (?, ?, ?, ?, 1736683200, 40712800, -74006000, 'exact', 'manual')`,
          [id, car, ctx.user.id, tripId]
        );
      }

      const res = await withSpies(path.spies(), () =>
        ctx.authed('DELETE', `/api/v1/trips/${tripId}?timeZone=${encodeURIComponent(NY)}`)
      );

      expect(res.status, await res.text()).toBe(200);
      expect(await ctx.sql.all('SELECT id FROM trip_checkins')).toEqual([
        { id: 'elsewhere-checkin' },
      ]);
    });
  }
});
