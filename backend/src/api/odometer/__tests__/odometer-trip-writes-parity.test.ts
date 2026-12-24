import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { odometerEntries, photos, tripCheckins, trips } from '../../../db/schema';
import * as grants from '../../../permissions/grants';
import * as routeGuard from '../../../permissions/route-guard';
import {
  createTestApp,
  ON_POSTGRES,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';
import * as tripService from '../../trips/service';
import { referenceApp } from './reference/app';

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

type Ids = Record<string, string>;

interface EditStep {
  method: 'PUT' | 'DELETE';
  area: 'odometer' | 'trips';
  target: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  version?: 'current' | 'stale';
}

const NY = 'America/New_York';
const STALE = '2020-01-01T00:00:00.000Z';
const day = (date: string) => `${date}T12:00:00.000Z`;

const editSteps: EditStep[] = [
  { method: 'PUT', area: 'odometer', target: 'A', body: {} },
  { method: 'PUT', area: 'odometer', target: 'A', body: { note: 'after service' } },
  { method: 'PUT', area: 'odometer', target: 'A', body: { odometer: 5_050, timeZone: NY } },
  { method: 'PUT', area: 'odometer', target: 'A', body: { odometer: 6_500, timeZone: NY } },
  { method: 'PUT', area: 'odometer', target: 'A', body: { odometer: 900, timeZone: NY } },
  { method: 'PUT', area: 'odometer', target: 'A', body: { recordedAt: day('2025-01-06') } },
  { method: 'PUT', area: 'odometer', target: 'C', body: { odometer: 4_500, timeZone: NY } },
  { method: 'PUT', area: 'odometer', target: 'C', body: { odometer: 4_050, timeZone: NY } },
  { method: 'PUT', area: 'odometer', target: 'E', body: { recordedAt: day('2025-01-06') } },
  { method: 'PUT', area: 'odometer', target: 'A', body: { note: 'stale' }, version: 'stale' },
  { method: 'PUT', area: 'odometer', target: 'A', body: { note: 'fresh' }, version: 'current' },
  { method: 'PUT', area: 'odometer', target: 'missing', body: { note: 'nobody' } },
  { method: 'DELETE', area: 'odometer', target: 'B', version: 'stale' },
  { method: 'DELETE', area: 'odometer', target: 'B', version: 'current' },
  { method: 'DELETE', area: 'odometer', target: 'A' },
  { method: 'DELETE', area: 'odometer', target: 'missing' },
  { method: 'PUT', area: 'trips', target: 'T2', body: {} },
  { method: 'PUT', area: 'trips', target: 'T2', body: { purpose: 'personal', note: 'Shop' } },
  { method: 'PUT', area: 'trips', target: 'T2', body: { startOdometer: 5_250 } },
  { method: 'PUT', area: 'trips', target: 'T2', body: { startOdometer: 5_100 } },
  { method: 'PUT', area: 'trips', target: 'T2', body: { startOdometer: 5_300 } },
  { method: 'PUT', area: 'trips', target: 'T2', body: { endOdometer: 5_400, timeZone: NY } },
  { method: 'PUT', area: 'trips', target: 'T2', body: { tripDate: day('2025-01-16') } },
  { method: 'PUT', area: 'trips', target: 'missing', body: { note: 'nobody' } },
  { method: 'DELETE', area: 'trips', target: 'T1', query: { timeZone: NY } },
  { method: 'DELETE', area: 'trips', target: 'T3', query: { keepOdometer: 'false', timeZone: NY } },
  { method: 'DELETE', area: 'trips', target: 'T2', query: { keepOdometer: 'false', timeZone: NY } },
  { method: 'DELETE', area: 'trips', target: 'missing' },
];

const editPaths: ((run: () => Promise<unknown>) => Promise<unknown>)[] = [
  (run) => run(),
  (run) => withSpies([() => spyOn(routeGuard, 'defersSession').mockReturnValue(false)], run),
  (run) =>
    withSpies(
      [
        () => spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
        () => spyOn(repos().odometer, 'updateInOneStatement').mockResolvedValue(null),
        () => spyOn(repos().odometer, 'deleteInOneStatement').mockResolvedValue(null),
        () => spyOn(tripService.oneStatementTrip, 'update').mockResolvedValue(null),
        () => spyOn(tripService.oneStatementTrip, 'delete').mockResolvedValue(null),
      ],
      run
    ),
];

async function created(request: RequestFn, path: string, body: object): Promise<string> {
  const res = await request('POST', path, body);
  const parsed = (await res.json()) as { data: { id: string } };
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

async function seedEdits(car: string): Promise<Ids> {
  const reading = (odometer: number, date: string) => ({
    odometer,
    recordedAt: day(date),
    timeZone: NY,
  });
  const trip = (startOdometer: number, endOdometer: number, date: string) => ({
    vehicleId: car,
    startOdometer,
    endOdometer,
    purpose: 'business',
    tripDate: day(date),
    timeZone: NY,
  });
  const odometer = `/api/v1/odometer/${car}`;
  const ids: Ids = {
    A: await created(ctx.authed, odometer, reading(5_000, '2025-01-10')),
    B: await created(ctx.authed, odometer, reading(6_000, '2025-02-01')),
    C: await created(ctx.authed, odometer, reading(4_000, '2025-01-05')),
    E: await created(editor.request, odometer, reading(4_200, '2025-01-07')),
    T1: await created(ctx.authed, '/api/v1/trips', trip(5_000, 5_200, '2025-01-12')),
    T2: await created(ctx.authed, '/api/v1/trips', trip(5_200, 5_300, '2025-01-14')),
    T3: await created(ctx.authed, '/api/v1/trips', trip(5_200, 5_200, '2025-01-12')),
  };
  const db = appContext().asyncDb;
  const outOfOrder = (id: string, odometer: number, date: string) => ({
    id,
    vehicleId: car,
    userId: ctx.user.id,
    odometer,
    recordedAt: new Date(day(date)),
  });
  ids.D = `${car}-older-high`;
  ids.F = `${car}-older-low`;
  await db
    .insert(odometerEntries)
    .values([outOfOrder(ids.D, 4_100, '2025-01-01'), outOfOrder(ids.F, 3_900, '2025-01-03')]);
  ids.photo = `${car}-photo`;
  await db.insert(photos).values({
    id: ids.photo,
    userId: ctx.user.id,
    entityType: 'odometer_entry',
    entityId: ids.A as string,
    fileName: 'dash.jpg',
    mimeType: 'image/jpeg',
    fileSize: 1_234,
  });
  ids.checkin = `${car}-checkin`;
  await db.insert(tripCheckins).values({
    id: ids.checkin,
    vehicleId: car,
    userId: ctx.user.id,
    tripId: ids.T1 as string,
    recordedAt: new Date(day('2025-01-12')),
    latE6: 40_712_800,
    lngE6: -74_006_000,
    locPrecision: 'exact',
    kind: 'manual',
  });
  return ids;
}

function labelled(car: string, ids: Ids, value: unknown): unknown {
  let text = JSON.stringify(value).replaceAll(car, '<car>');
  for (const [label, id] of Object.entries(ids)) text = text.replaceAll(id, `<${label}>`);
  return JSON.parse(text);
}

async function currentVersion(id: string): Promise<string> {
  const res = await ctx.authed('GET', `/api/v1/odometer/entry/${id}`);
  if (res.status !== 200) return STALE;
  return ((await res.json()) as { data: { updatedAt: string } }).data.updatedAt;
}

async function sendEdit(request: RequestFn, step: EditStep, ids: Ids) {
  const id = ids[step.target] ?? 'no-such-entry';
  const version = step.version === 'current' ? await currentVersion(id) : STALE;
  const expected: Record<string, string> = step.version ? { expectedUpdatedAt: version } : {};
  const query =
    step.method === 'DELETE' ? new URLSearchParams({ ...step.query, ...expected }).toString() : '';
  const path = `/api/v1/${step.area}/${id}${query ? `?${query}` : ''}`;
  const res = await request(step.method, path, step.body && { ...step.body, ...expected });
  return { status: res.status, body: await res.json() };
}

async function editedState(car: string, ids: Ids) {
  const db = appContext().asyncDb;
  const entries = await db
    .select()
    .from(odometerEntries)
    .where(eq(odometerEntries.vehicleId, car))
    .orderBy(asc(odometerEntries.recordedAt), asc(odometerEntries.odometer));
  const tripRows = await db
    .select()
    .from(trips)
    .where(eq(trips.vehicleId, car))
    .orderBy(asc(trips.startOdometer), asc(trips.endOdometer));
  const known = new Set(Object.values(ids));
  const named = (row: { id: string }) => ({ ...row, id: known.has(row.id) ? row.id : 'new' });
  const photoRows = await db.select({ id: photos.id, entityId: photos.entityId }).from(photos);
  const checkins = await db
    .select({ id: tripCheckins.id, tripId: tripCheckins.tripId })
    .from(tripCheckins)
    .where(eq(tripCheckins.vehicleId, car));
  return labelled(car, ids, {
    entries: entries.map(named),
    trips: tripRows,
    photos: photoRows.filter((row) => row.id === ids.photo),
    checkins,
  });
}

async function sharedCars(): Promise<string[]> {
  const fresh: string[] = [];
  for (const nickname of ['fast', 'eager', 'slow', 'dev']) {
    const car = await seedVehicle(ctx, { nickname, extra: { initialMileage: 1_000 } });
    await editor.acceptShare(car, 'editor');
    await viewer.acceptShare(car, 'viewer');
    fresh.push(car);
  }
  return fresh;
}

const devApp = referenceApp();

function onDev(cookie: string): RequestFn {
  return async (method, path, body) =>
    devApp.request(path, {
      method,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookie,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
}

async function compareEdits(who: string, request: RequestFn, cookie: string): Promise<void> {
  const editCars = await sharedCars();
  const ids: Ids[] = [];
  for (const car of editCars) ids.push(await seedEdits(car));
  const senders = [...editPaths.map(() => request), onDev(cookie)];
  const runs = [...editPaths, (run: () => Promise<unknown>) => run()];
  for (const [n, step] of editSteps.entries()) {
    const answers = [];
    for (const [i, car] of editCars.entries()) {
      const run = runs[i] as (go: () => Promise<unknown>) => Promise<unknown>;
      const send = senders[i] as RequestFn;
      const carIds = ids[i] as Ids;
      answers.push(labelled(car, carIds, await run(() => sendEdit(send, step, carIds))));
    }
    const label = { who, step: n, ...step };
    for (const answer of answers.slice(0, 3)) {
      expect({ ...label, answer }).toEqual({ ...label, answer: answers[3] });
    }
  }
  const states = [];
  for (const [i, car] of editCars.entries()) states.push(await editedState(car, ids[i] as Ids));
  for (const state of states.slice(0, 3)) {
    expect({ who, state }).toEqual({ who, state: states[3] });
  }
}

describe('odometer and trip edits and deletes', () => {
  test(
    'answer and store exactly as dev and the locked path, for owner, editor, viewer and a stranger',
    async () => {
      const stranger = await createInvitee(ctx, 'writes-stranger');
      const callers: [string, () => RequestFn, () => string][] = [
        ['owner', () => ctx.authed, () => ctx.cookie],
        ['editor', () => editor.request, () => editor.cookie],
        ['viewer', () => viewer.request, () => viewer.cookie],
        ['stranger', () => stranger.request, () => stranger.cookie],
      ];
      const limits = CONFIG as { disableRateLimit: boolean };
      const limited = limits.disableRateLimit;
      limits.disableRateLimit = true;
      setSystemTime(new Date('2025-03-01T15:00:00.000Z'));
      try {
        for (const [who, request, cookie] of callers) await compareEdits(who, request(), cookie());
      } finally {
        setSystemTime();
        limits.disableRateLimit = limited;
      }
    },
    SETUP_TIMEOUT_MS
  );
});

describe.if(ON_POSTGRES)('odometer and trip edits and deletes on Postgres', () => {
  test('take 3 round trips or fewer before the response', async () => {
    const car = cars[0] as string;
    const ids = await seedEdits(car);
    const { cookie } = await requestAs(ctx, ctx.user.id);
    const send = (method: string, path: string, body?: object) =>
      sendSweepCall(ctx.app, cookie, method, path, body ? { body } : {});
    const current = async () => ({
      note: 'checked',
      expectedUpdatedAt: await currentVersion(ids.A as string),
    });
    const traced: [string, string, (() => Promise<object>)?][] = [
      ['PUT', `/api/v1/odometer/${ids.A}`, async () => ({ odometer: 5_050, timeZone: NY })],
      ['PUT', `/api/v1/odometer/${ids.A}`, current],
      ['PUT', `/api/v1/trips/${ids.T2}`, async () => ({ note: 'Shop' })],
      ['PUT', `/api/v1/trips/${ids.T2}`, async () => ({ startOdometer: 5_250 })],
      ['DELETE', `/api/v1/trips/${ids.T1}?timeZone=${encodeURIComponent(NY)}`],
      ['DELETE', `/api/v1/trips/${ids.T3}`],
      ['DELETE', `/api/v1/odometer/${ids.A}`],
    ];
    const counted = [];
    for (const [method, path, bodyOf] of traced) {
      const body = await bodyOf?.();
      await traceRequest(() => send('GET', '/api/v1/auth/me'), false);
      const trace = await traceRequest(() => send(method, path, body), false);
      counted.push({
        method,
        path,
        status: trace.status,
        roundTrips: trace.roundTrips,
        sql: trace.sql,
      });
    }
    for (const row of counted) {
      expect({ ...row, ok: row.status === 200 && row.roundTrips <= 3 }).toMatchObject({ ok: true });
    }
    const opensTransaction = (sql: string[]) => sql.some((text) => /^\s*begin/i.test(text));
    const unlocked = [counted[1], counted[2]].map((row) => opensTransaction(row?.sql ?? []));
    expect(unlocked, 'an unlocked single-statement write sends no BEGIN/COMMIT').toEqual([
      false,
      false,
    ]);
    const cascade = (counted[4]?.sql ?? []).filter(
      (text) =>
        text.includes('delete from "trips"') &&
        text.includes('delete from "trip_checkins"') &&
        text.includes('"odometer_entries"')
    );
    expect(cascade, 'the trip, its check-ins and its reading change in one statement').toHaveLength(
      1
    );
    const left = await appContext()
      .asyncDb.select({ id: photos.id })
      .from(photos)
      .where(eq(photos.id, ids.photo as string));
    expect(left, 'the reading delete took its photo rows').toEqual([]);
  });
});
