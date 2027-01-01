import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import * as cuid2 from '@paralleldrive/cuid2';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import * as dialect from '../../../db/dialect';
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

const fixedIds = { issued: 0 };
const nextFixedId = () => `fixed${String(++fixedIds.issued).padStart(19, '0')}`;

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
  spyOn(cuid2, 'createId').mockImplementation(nextFixedId);
  const ctx = await createTestApp({ id: OWNER, email: `${OWNER}@parity.test` });
  open = ctx;
  for (const car of [D, C, B, A]) await seedCar(ctx, car);
  await ctx.sql.run("INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD')", [
    OWNER,
  ]);
  await seedUser(ctx, VIEWER);
  await seedUser(ctx, STRANGER);
  await seedCar(ctx, STRANGER_CAR, STRANGER);
  await share(ctx, A, OWNER, VIEWER, 'viewer');
  await share(ctx, B, OWNER, VIEWER, 'viewer');
  await share(ctx, C, OWNER, VIEWER, 'viewer');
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

const idOf = (item: unknown): string | undefined =>
  item !== null && typeof item === 'object' && 'id' in item && typeof item.id === 'string'
    ? item.id
    : undefined;

function byId(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(byId);
    if (!items.every((item) => idOf(item) !== undefined)) return items;
    return items.sort((a, b) => String(idOf(a)).localeCompare(String(idOf(b))));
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

const CAR_LOCKS = 'locked_cars as (select 1 from "vehicles"';
const CAR_LOCKS_END = ' for share)';

function carLockProbe(query: SQL): SQL | undefined {
  const { sql: text, params } = new PgDialect().sqlToQuery(query);
  const start = text.indexOf(CAR_LOCKS);
  if (start < 0) return undefined;
  const end = text.indexOf(CAR_LOCKS_END, start) + CAR_LOCKS_END.length;
  const probe = `${text
    .slice(0, end)
    .replace(
      CAR_LOCKS,
      'locked_cars as (select "vehicles"."id" as id from "vehicles"'
    )} select id from locked_cars`;
  return sql.join(
    probe
      .split(/\$(\d+)/)
      .map((part, i) => (i % 2 === 0 ? sql.raw(part) : sql`${params[Number(part) - 1]}`))
  );
}

async function carLockOrders(call: Call): Promise<string[][]> {
  const s = await seeded();
  const send = dialect.rawAll;
  const orders: string[][] = [];
  spyOn(dialect, 'rawAll').mockImplementation(async (db, query) => {
    const probe = carLockProbe(query);
    if (probe) orders.push((await send<{ id: string }>(db, probe)).map((row) => row.id));
    return send(db, query);
  });
  const { cookie, method, path, body } = call(s);
  const res = await sendSweepCall(
    s.ctx.app,
    cookie,
    method,
    path,
    body === undefined ? {} : { body }
  );
  expect(res.status, await res.text()).toBe(200);
  return orders;
}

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
      const legs = now.tables.expenses as { id: string; vehicle_id: string }[];
      const onCar = (car: string) => legs.filter((leg) => leg.vehicle_id === car).length;
      expect([onCar(A), onCar(B), onCar(C), onCar(D)]).toEqual([2, 1, 2, 1]);
      const photo = (now.tables.photos as { id: string; entity_id: string }[]).find(
        (row) => row.id === 'photo-1'
      );
      expect(legs.some((leg) => leg.id === photo?.entity_id)).toBe(true);
      const siblings = (now.body as { data: { siblings: { id: string }[] } }).data.siblings;
      expect(siblings.map((leg) => leg.id)).toEqual([...new Set(siblings.map((leg) => leg.id))]);
      expect(siblings).toHaveLength(3);
      expect(throughAuthorization(now.sql)).toEqual(throughAuthorization(dev.sql));
      expect(locksInOrder(now.sql)).toEqual(locksInOrder(dev.sql));
      expect(now.roundTrips).toBeLessThan(dev.roundTrips);
      console.info(`PUT split round trips: dev ${dev.roundTrips}, now ${now.roundTrips}`);
      expect(locksInOrder(now.sql)).toEqual(ON_POSTGRES ? PUT_LOCKS : []);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a delete removes the legs, their photos and stored files as dev did, in fewer round trips on Postgres',
    async () => {
      const { dev, now } = await both(deleteCall);
      expect(now.status).toBe(200);
      expect(now.storageDeletes).toEqual(['ref-2', 'ref-3']);
      expect((now.tables.photos as { id: string }[]).map((row) => row.id)).toEqual(['photo-1']);
      expect(throughAuthorization(now.sql)).toEqual(throughAuthorization(dev.sql));
      expect(locksInOrder(now.sql)).toEqual(locksInOrder(dev.sql));
      if (ON_POSTGRES) expect(now.roundTrips).toBeLessThan(dev.roundTrips);
      else expect(now.sql, 'SQLite keeps the dev delete path').toEqual(dev.sql);
      console.info(`DELETE split round trips: dev ${dev.roundTrips}, now ${now.roundTrips}`);
      expect(locksInOrder(now.sql)).toEqual(ON_POSTGRES ? DELETE_LOCKS : []);
    },
    SETUP_TIMEOUT_MS
  );

  test.if(ON_POSTGRES)(
    'an edit locks its cars in id order, not in the order the request or the table lists them',
    async () => {
      const orders = await carLockOrders(editCall);
      expect(orders.length).toBeGreaterThan(0);
      for (const order of orders) expect(order).toEqual([A, B, C, D]);
    },
    SETUP_TIMEOUT_MS
  );

  test.if(ON_POSTGRES)(
    'a delete locks its cars in id order, not in the order the table lists them',
    async () => {
      const orders = await carLockOrders(deleteCall);
      expect(orders.length).toBeGreaterThan(0);
      for (const order of orders) expect(order).toEqual([A, B, C]);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'the viewer holds one role on every car of both groups, so a refusal does not hang on row order',
    async () => {
      const s = await seeded();
      const roles = await s.ctx.sql.all<{ vehicle_id: string; role_id: string | null }>(
        `SELECT DISTINCT e.vehicle_id, ra.role_id FROM expenses e
         LEFT JOIN role_assignments ra ON ra.scope_id = e.vehicle_id AND ra.user_id = ?
         WHERE e.group_id IN (?, ?) ORDER BY e.vehicle_id`,
        [VIEWER, s.editGroup, s.deleteGroup]
      );
      expect(roles.map((row) => row.vehicle_id)).toEqual([A, B, C]);
      expect(new Set(roles.map((row) => row.role_id))).toEqual(new Set([shareRoleId('viewer')]));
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
