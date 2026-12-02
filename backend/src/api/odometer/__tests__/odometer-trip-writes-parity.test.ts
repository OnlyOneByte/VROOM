import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { odometerEntries, trips } from '../../../db/schema';
import * as grants from '../../../permissions/grants';
import * as routeGuard from '../../../permissions/route-guard';
import {
  createTestApp,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import * as tripService from '../../trips/service';

let ctx: TestApp;
let editor: Invitee;
let viewer: Invitee;
const cars: string[] = [];

type Step = { method: 'POST'; path: (car: string) => string; body: (car: string) => object };

const reading = (odometer: number, day: string) => ({
  method: 'POST' as const,
  path: (car: string) => `/api/v1/odometer/${car}`,
  body: () => ({ odometer, recordedAt: `${day}T12:00:00.000Z`, timeZone: 'America/New_York' }),
});

const trip = (start: number, end: number, day: string) => ({
  method: 'POST' as const,
  path: () => '/api/v1/trips',
  body: (car: string) => ({
    vehicleId: car,
    startOdometer: start,
    endOdometer: end,
    purpose: 'business',
    tripDate: `${day}T12:00:00.000Z`,
    timeZone: 'America/New_York',
  }),
});

const steps: Step[] = [
  reading(5_000, '2025-01-10'),
  reading(4_000, '2025-01-05'),
  reading(4_500, '2025-01-20'),
  reading(400, '2025-01-01'),
  trip(5_000, 5_200, '2025-01-12'),
  trip(5_100, 5_150, '2025-01-12'),
  trip(4_900, 4_950, '2025-01-15'),
  trip(5_300, 5_400, '2025-01-14'),
  reading(6_000, '2025-02-01'),
  trip(5_900, 6_000, '2025-02-01'),
  trip(6_000, 6_100, '2025-02-03'),
];

beforeEach(async () => {
  ctx = await createTestApp();
  cars.length = 0;
  for (const nickname of ['fast', 'eager', 'slow']) {
    cars.push(await seedVehicle(ctx, { nickname, extra: { initialMileage: 1_000 } }));
  }
  editor = await createInvitee(ctx, 'writes-editor');
  viewer = await createInvitee(ctx, 'writes-viewer');
  for (const car of cars) {
    await editor.acceptShare(car, 'editor');
    await viewer.acceptShare(car, 'viewer');
  }
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function withSpies<T>(spies: (() => { mockRestore(): void })[], run: () => Promise<T>) {
  const active = spies.map((make) => make());
  try {
    return await run();
  } finally {
    for (const spy of active) spy.mockRestore();
  }
}

const paths: ((run: () => Promise<unknown>) => Promise<unknown>)[] = [
  (run) => run(),
  (run) => withSpies([() => spyOn(routeGuard, 'defersSession').mockReturnValue(false)], run),
  (run) =>
    withSpies(
      [
        () => spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
        () => spyOn(repos().odometer, 'createIfClearlyInOrder').mockResolvedValue(null),
        () => spyOn(tripService.oneStatementTrip, 'create').mockResolvedValue(null),
      ],
      run
    ),
];

function comparable(car: string, status: number, body: unknown) {
  const text = JSON.stringify(body).replaceAll(car, '<car>');
  const parsed = JSON.parse(text) as { data?: Record<string, unknown> };
  if (parsed.data) delete parsed.data.id;
  return { status, body: parsed };
}

async function storedState(car: string) {
  const entries = await appContext()
    .asyncDb.select({
      odometer: odometerEntries.odometer,
      at: odometerEntries.recordedAt,
      note: odometerEntries.note,
      tripId: odometerEntries.sourceTripId,
    })
    .from(odometerEntries)
    .where(eq(odometerEntries.vehicleId, car))
    .orderBy(asc(odometerEntries.recordedAt), asc(odometerEntries.odometer));
  const tripRows = await appContext()
    .asyncDb.select({ start: trips.startOdometer, end: trips.endOdometer })
    .from(trips)
    .where(eq(trips.vehicleId, car))
    .orderBy(asc(trips.startOdometer));
  const tripIds = await appContext()
    .asyncDb.select({ id: trips.id, start: trips.startOdometer })
    .from(trips)
    .where(eq(trips.vehicleId, car));
  const startOf = new Map(tripIds.map((t) => [t.id, t.start]));
  return {
    entries: entries.map(({ tripId, ...entry }) => ({
      ...entry,
      linkedTrip: tripId === null ? null : (startOf.get(tripId) ?? 'missing'),
    })),
    trips: tripRows,
  };
}

describe('odometer and trip writes', () => {
  test('answer and store exactly as the old path, for owner, editor and viewer', async () => {
    const callers: [string, () => RequestFn][] = [
      ['owner', () => ctx.authed],
      ['editor', () => editor.request],
      ['viewer', () => viewer.request],
    ];
    setSystemTime(new Date());
    try {
      for (const [who, request] of callers) {
        for (const [n, step] of steps.entries()) {
          const answers = [];
          for (const [i, car] of cars.entries()) {
            const run = paths[i] as (go: () => Promise<unknown>) => Promise<unknown>;
            answers.push(
              await run(async () => {
                const res = await request()(step.method, step.path(car), step.body(car));
                return comparable(car, res.status, await res.json());
              })
            );
          }
          const label = { who, step: n };
          expect({ ...label, answer: answers[0] }).toEqual({ ...label, answer: answers[2] });
          expect({ ...label, answer: answers[1] }).toEqual({ ...label, answer: answers[2] });
        }
        const states = [];
        for (const car of cars) states.push(await storedState(car));
        expect({ who, state: states[0] }).toEqual({ who, state: states[2] });
        expect({ who, state: states[1] }).toEqual({ who, state: states[2] });
      }
    } finally {
      setSystemTime();
    }
  });
});
