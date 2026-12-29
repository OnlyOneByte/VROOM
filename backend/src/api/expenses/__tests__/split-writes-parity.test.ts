import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import * as cuid2 from '@paralleldrive/cuid2';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import type { PhotoRef } from '../../../db/schema';
import { errorHandler, optionalAuth } from '../../../middleware';
import { assignServerRole, shareRoleId } from '../../../permissions/grants';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import * as photoService from '../../photos/photo-service';
import { devSplitRoutes } from './reference/dev-split-writes';

const NOW = new Date('2025-06-15T12:00:00.000Z');
const OWNER = 'split-parity-owner';
const VIEWER = 'split-parity-viewer';
const STRANGER = 'split-parity-stranger';
const [A, B, C, D] = ['car-a', 'car-b', 'car-c', 'car-d'];
const STRANGER_CAR = 'car-stranger';

const realCuid2 = { ...cuid2 };
const fixedIds = { on: false, issued: 0 };

mock.module('@paralleldrive/cuid2', () => ({
  ...realCuid2,
  createId: () =>
    fixedIds.on ? `fixed${String(++fixedIds.issued).padStart(19, '0')}` : realCuid2.createId(),
}));

const devApp = new Hono();
devApp.onError(errorHandler);
devApp.use('/api/*', optionalAuth);
devApp.use('/api/*', routeGuard);
devApp.route('/api/v1/expenses', devSplitRoutes);

type Mode = 'dev' | 'new';

interface Seeded {
  ctx: TestApp;
  cookies: Record<string, string>;
  editGroup: string;
  deleteGroup: string;
}

interface Outcome {
  status: number;
  body: unknown;
  tables: Record<string, unknown>;
  storageDeletes: string[];
  roundTrips: number;
  sql: string[];
}

let open: TestApp | undefined;

afterEach(() => {
  open?.close();
  open = undefined;
  fixedIds.on = false;
  setSystemTime();
  mock.restore();
});

async function seedUser(ctx: TestApp, id: string): Promise<void> {
  await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
    id,
    `${id}@parity.test`,
    id,
  ]);
  await assignServerRole(appContext().asyncDb, id, 'member');
}

async function share(
  ctx: TestApp,
  vehicleId: string,
  ownerId: string,
  memberId: string,
  level: 'viewer' | 'editor'
): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, 'accepted', ?)",
    [
      `share-${vehicleId}-${memberId}`,
      vehicleId,
      ownerId,
      memberId,
      level,
      `${memberId}@parity.test`,
    ]
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${vehicleId}-${memberId}`, memberId, shareRoleId(level), vehicleId, ownerId]
  );
}

async function attachPhoto(ctx: TestApp, n: number, expenseId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES ('prov-1', ?, 'storage', 'fake', 'Fake storage', 'unused', 'active') ON CONFLICT DO NOTHING`,
    [OWNER]
  );
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, 'expense', ?, 'photo.jpg', 'image/jpeg', 1024)`,
    [`photo-${n}`, OWNER, expenseId]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, 'prov-1', ?, 'active')`,
    [`ref-${n}`, `photo-${n}`, `files/photo-${n}.jpg`]
  );
}

interface SplitBody {
  groupId: string;
  siblings: { id: string; vehicleId: string }[];
}

async function createSplit(ctx: TestApp, cookie: string, cars: string[]): Promise<SplitBody> {
  const res = await sendSweepCall(ctx.app, cookie, 'POST', '/api/v1/expenses/split', {
    body: {
      splitConfig: { method: 'even', vehicleIds: cars },
      category: 'maintenance',
      totalAmount: 30,
      date: '2025-06-01T00:00:00.000Z',
      description: 'parity split',
      tags: ['shared'],
    },
  });
  const parsed = await json<DataEnvelope<SplitBody>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data;
}

async function seeded(): Promise<Seeded> {
  setSystemTime(NOW);
  fixedIds.issued = 0;
  fixedIds.on = true;
  const ctx = await createTestApp({ id: OWNER, email: `${OWNER}@parity.test` });
  open = ctx;
  for (const car of [A, B, C, D]) await seedCar(ctx, car);
  await ctx.sql.run("INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD')", [
    OWNER,
  ]);
  await seedUser(ctx, VIEWER);
  await seedUser(ctx, STRANGER);
  await seedCar(ctx, STRANGER_CAR, STRANGER);
  await share(ctx, A, OWNER, VIEWER, 'viewer');
  await share(ctx, B, OWNER, VIEWER, 'viewer');
  await share(ctx, STRANGER_CAR, STRANGER, OWNER, 'editor');
  const cookies = {
    owner: (await requestAs(ctx, OWNER)).cookie,
    viewer: (await requestAs(ctx, VIEWER)).cookie,
    stranger: (await requestAs(ctx, STRANGER)).cookie,
  };
  const edit = await createSplit(ctx, cookies.owner, [A, B]);
  const removedLeg = edit.siblings.find((leg) => leg.vehicleId === B);
  await attachPhoto(ctx, 1, removedLeg?.id ?? '');
  const doomed = await createSplit(ctx, cookies.owner, [A, B, C]);
  await attachPhoto(ctx, 2, doomed.siblings[0]?.id ?? '');
  await attachPhoto(ctx, 3, doomed.siblings[2]?.id ?? '');
  return { ctx, cookies, editGroup: edit.groupId, deleteGroup: doomed.groupId };
}

function byId(value: unknown): unknown {
  if (Array.isArray(value)) {
    const keyed = value.every(
      (item) => item !== null && typeof item === 'object' && typeof item.id === 'string'
    );
    if (keyed) return Object.fromEntries(value.map((item) => [item.id, byId(item)]));
    return value.map(byId);
  }
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, byId(field)]));
}

async function tables(ctx: TestApp): Promise<Record<string, unknown>> {
  return {
    expenses: byId(await ctx.sql.all('SELECT * FROM expenses')),
    photos: byId(await ctx.sql.all('SELECT * FROM photos')),
    photoRefs: byId(await ctx.sql.all('SELECT * FROM photo_refs')),
  };
}

type Call = (s: Seeded) => { cookie: string; method: string; path: string; body?: unknown };

async function run(mode: Mode, call: Call): Promise<Outcome & { before: Record<string, unknown> }> {
  const s = await seeded();
  const before = await tables(s.ctx);
  const storageDeletes: string[] = [];
  spyOn(photoService, 'deleteStoredPhotoObjects').mockImplementation(async (refs: PhotoRef[]) => {
    storageDeletes.push(...refs.map((ref) => ref.id));
  });
  const { cookie, method, path, body } = call(s);
  const app = mode === 'dev' ? devApp : s.ctx.app;
  let response: Response | undefined;
  const trace = await traceRequest(async () => {
    response = await sendSweepCall(app, cookie, method, path, body === undefined ? {} : { body });
    return response.clone() as Response;
  }, false);
  const outcome = {
    status: trace.status,
    body: byId(await (response as Response).json()),
    tables: await tables(s.ctx),
    storageDeletes: storageDeletes.sort(),
    roundTrips: trace.roundTrips,
    sql: trace.sql,
    before,
  };
  s.ctx.close();
  open = undefined;
  mock.restore();
  fixedIds.on = false;
  return outcome;
}

async function both(
  call: Call
): Promise<{ dev: Outcome & { before: Record<string, unknown> }; now: Outcome }> {
  const dev = await run('dev', call);
  const now = await run('new', call);
  expect({ status: now.status, body: now.body }).toEqual({ status: dev.status, body: dev.body });
  expect(now.tables).toEqual(dev.tables);
  expect(now.storageDeletes).toEqual(dev.storageDeletes);
  return { dev, now };
}

const SNAPSHOT = /snapshot_cars/;

function throughAuthorization(sql: string[]): string[] {
  const at = sql.findIndex((text) => SNAPSHOT.test(text));
  expect(at).toBeGreaterThan(0);
  return sql.slice(0, at + 1);
}

const LOCK = /pg_advisory_xact_lock|"(\w+)"\."|for (key share|share|no key update|update)\b/g;

function locksInOrder(sql: string[]): string[] {
  const locks: string[] = [];
  for (const text of sql) {
    let table = '';
    for (const [token, from, lock] of text.matchAll(LOCK)) {
      if (from) table = from;
      else if (lock) locks.push(`${table}:${lock}`);
      else locks.push(token);
    }
  }
  return locks;
}

const PREFS = 'user_preferences:key share';
const ADVISORY = 'pg_advisory_xact_lock';
const CAR = 'vehicles:share';
const LEGS = 'expenses:update';
const PUT_LOCKS = [PREFS, ADVISORY, PREFS, CAR, CAR, CAR, CAR, LEGS, CAR, CAR];
const DELETE_LOCKS = [ADVISORY, PREFS, CAR, LEGS];

const editCall: Call = (s) => ({
  cookie: s.cookies.owner,
  method: 'PUT',
  path: `/api/v1/expenses/split/${s.editGroup}`,
  body: { splitConfig: { method: 'even', vehicleIds: [D, A, C] }, totalAmount: 45 },
});

const deleteCall: Call = (s) => ({
  cookie: s.cookies.owner,
  method: 'DELETE',
  path: `/api/v1/expenses/split/${s.deleteGroup}`,
});

describe('split writes match dev', () => {
  test(
    'an edit that changes, adds and removes legs answers and stores what dev did, in fewer round trips',
    async () => {
      const { dev, now } = await both(editCall);
      expect(now.status).toBe(200);
      expect(now.tables).not.toEqual(dev.before);
      const legs = Object.values(now.tables.expenses as Record<string, { vehicle_id: string }>);
      const onCar = (car: string) => legs.filter((leg) => leg.vehicle_id === car).length;
      expect([onCar(A), onCar(B), onCar(C), onCar(D)]).toEqual([2, 1, 2, 1]);
      const photo = (now.tables.photos as Record<string, { entity_id: string }>)['photo-1'];
      expect(legs.some((leg) => (leg as { id?: string }).id === photo?.entity_id)).toBe(true);
      expect(throughAuthorization(now.sql)).toEqual(throughAuthorization(dev.sql));
      expect(locksInOrder(now.sql)).toEqual(locksInOrder(dev.sql));
      expect(now.roundTrips).toBeLessThan(dev.roundTrips);
      console.info(`PUT split round trips: dev ${dev.roundTrips}, now ${now.roundTrips}`);
      expect(locksInOrder(now.sql)).toEqual(ON_POSTGRES ? PUT_LOCKS : []);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a delete removes the legs, their photos and stored files as dev did, in fewer round trips',
    async () => {
      const { dev, now } = await both(deleteCall);
      expect(now.status).toBe(200);
      expect(now.storageDeletes).toEqual(['ref-2', 'ref-3']);
      expect(Object.keys(now.tables.photos as object)).toEqual(['photo-1']);
      expect(throughAuthorization(now.sql)).toEqual(throughAuthorization(dev.sql));
      expect(locksInOrder(now.sql)).toEqual(locksInOrder(dev.sql));
      expect(now.roundTrips).toBeLessThan(dev.roundTrips);
      console.info(`DELETE split round trips: dev ${dev.roundTrips}, now ${now.roundTrips}`);
      expect(locksInOrder(now.sql)).toEqual(ON_POSTGRES ? DELETE_LOCKS : []);
    },
    SETUP_TIMEOUT_MS
  );

  const refused: [string, Call, number][] = [
    ['a viewer edit', (s) => ({ ...editCall(s), cookie: s.cookies.viewer }), 403],
    ['a viewer delete', (s) => ({ ...deleteCall(s), cookie: s.cookies.viewer }), 403],
    ['a stranger edit', (s) => ({ ...editCall(s), cookie: s.cookies.stranger }), 404],
    ['a stranger delete', (s) => ({ ...deleteCall(s), cookie: s.cookies.stranger }), 404],
    [
      'an edit naming a car twice',
      (s) => ({
        ...editCall(s),
        body: { splitConfig: { method: 'even', vehicleIds: [A, A] }, totalAmount: 45 },
      }),
      400,
    ],
    [
      'an edit onto a car another account owns',
      (s) => ({
        ...editCall(s),
        body: { splitConfig: { method: 'even', vehicleIds: [A, STRANGER_CAR] }, totalAmount: 45 },
      }),
      400,
    ],
    [
      'an edit against a stale version',
      (s) => ({
        ...editCall(s),
        body: {
          splitConfig: { method: 'even', vehicleIds: [A, C] },
          totalAmount: 45,
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        },
      }),
      409,
    ],
  ];

  for (const [name, call, status] of refused) {
    test(
      `${name} is refused with dev's status and body and writes nothing`,
      async () => {
        const { dev, now } = await both(call);
        expect(now.status).toBe(status);
        expect(now.tables).toEqual(dev.before);
        if (status !== 409) expect(now.sql).toEqual(dev.sql);
        else expect(throughAuthorization(now.sql)).toEqual(throughAuthorization(dev.sql));
      },
      SETUP_TIMEOUT_MS
    );
  }
});
