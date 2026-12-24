import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import budgets from '../../../../query-budgets.json';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { type QueryTrace, traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { devApp, type Server } from './reference/dev-app';

const CAR = 'trips-car';
const SECOND_CAR = 'trips-second-car';
const REMINDER = 'trips-reminder';
const MILEAGE_REMINDER = 'trips-mileage-reminder';
const ENDING_REMINDER = 'trips-ending-reminder';
const CARLESS_REMINDER = 'trips-carless-reminder';
const VERSION = '2025-06-01T12:00:00.000Z';
const NOW = new Date('2025-07-01T12:00:00.000Z');
const ENGINE = ON_POSTGRES ? 'postgres' : 'sqlite';

type Route =
  | 'PUT /api/v1/reminders/:id'
  | 'DELETE /api/v1/reminders/:id'
  | 'POST /api/v1/reminders/:id/mark-serviced'
  | 'GET /api/v1/reminders/notifications';

type Who = 'owner' | 'editor' | 'coOwner';

interface Variant {
  name: string;
  route: Route;
  who: Who;
  method: 'PUT' | 'DELETE' | 'POST' | 'GET';
  path: string;
  body?: object;
  roundTrips: Record<typeof ENGINE, number>;
  devRoundTrips: number;
}

const PUT: Route = 'PUT /api/v1/reminders/:id';
const DELETE: Route = 'DELETE /api/v1/reminders/:id';
const SERVICED: Route = 'POST /api/v1/reminders/:id/mark-serviced';
const FEED: Route = 'GET /api/v1/reminders/notifications';
const reminderPath = (id = REMINDER) => `/api/v1/reminders/${id}`;
const servicePath = (id: string) => `/api/v1/reminders/${id}/mark-serviced?timeZone=UTC`;

const PLAIN_EDIT = { sqlite: 5, postgres: 7 };
const RELINK = { sqlite: 7, postgres: 9 };
const SERVICE = { sqlite: 5, postgres: 7 };
const REMOVAL = { sqlite: 8, postgres: 10 };
const NOTIFICATIONS = { sqlite: 2, postgres: 2 };
const SHARED_NOTIFICATIONS = { sqlite: 3, postgres: 3 };

const VARIANTS: Variant[] = [
  {
    name: 'a plain edit by the owner',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { name: 'Renamed' },
    roundTrips: PLAIN_EDIT,
    devRoundTrips: 15,
  },
  {
    name: 'an edit at the expected version',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { name: 'Renamed', expectedUpdatedAt: VERSION },
    roundTrips: PLAIN_EDIT,
    devRoundTrips: 15,
  },
  {
    name: 'an edit by a shared-car editor',
    route: PUT,
    who: 'editor',
    method: 'PUT',
    path: reminderPath(),
    body: { name: 'By editor' },
    roundTrips: PLAIN_EDIT,
    devRoundTrips: 15,
  },
  {
    name: 'an edit that switches a time reminder to mileage',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { triggerMode: 'mileage', intervalMileage: 5000 },
    roundTrips: PLAIN_EDIT,
    devRoundTrips: 16,
  },
  {
    name: 'a form save that sends the same car',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { name: 'Form save', vehicleIds: [CAR] },
    roundTrips: RELINK,
    devRoundTrips: 16,
  },
  {
    name: 'an edit that adds a car',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { vehicleIds: [CAR, SECOND_CAR] },
    roundTrips: RELINK,
    devRoundTrips: 18,
  },
  {
    name: 'an edit that moves the reminder to another car',
    route: PUT,
    who: 'owner',
    method: 'PUT',
    path: reminderPath(),
    body: { vehicleIds: [SECOND_CAR] },
    roundTrips: RELINK,
    devRoundTrips: 17,
  },
  {
    name: 'a time reminder marked serviced by the owner',
    route: SERVICED,
    who: 'owner',
    method: 'POST',
    path: servicePath(REMINDER),
    roundTrips: SERVICE,
    devRoundTrips: 8,
  },
  {
    name: 'a mileage reminder marked serviced by the owner',
    route: SERVICED,
    who: 'owner',
    method: 'POST',
    path: servicePath(MILEAGE_REMINDER),
    roundTrips: SERVICE,
    devRoundTrips: 9,
  },
  {
    name: 'a mileage reminder marked serviced by an editor',
    route: SERVICED,
    who: 'editor',
    method: 'POST',
    path: servicePath(MILEAGE_REMINDER),
    roundTrips: SERVICE,
    devRoundTrips: 9,
  },
  {
    name: 'a reminder whose last service ends it',
    route: SERVICED,
    who: 'owner',
    method: 'POST',
    path: servicePath(ENDING_REMINDER),
    roundTrips: SERVICE,
    devRoundTrips: 8,
  },
  {
    name: 'a delete by the owner at the expected version',
    route: DELETE,
    who: 'owner',
    method: 'DELETE',
    path: reminderPath(REMINDER) + `?expectedUpdatedAt=${VERSION}`,
    roundTrips: REMOVAL,
    devRoundTrips: 11,
  },
  {
    name: 'a delete by a co-owner',
    route: DELETE,
    who: 'coOwner',
    method: 'DELETE',
    path: reminderPath(),
    roundTrips: REMOVAL,
    devRoundTrips: 11,
  },
  {
    name: 'a delete of a reminder with a booked expense',
    route: DELETE,
    who: 'owner',
    method: 'DELETE',
    path: reminderPath(MILEAGE_REMINDER),
    roundTrips: REMOVAL,
    devRoundTrips: 11,
  },
  {
    name: 'a delete of a reminder linked to no car',
    route: DELETE,
    who: 'owner',
    method: 'DELETE',
    path: reminderPath(CARLESS_REMINDER),
    roundTrips: REMOVAL,
    devRoundTrips: 11,
  },
  {
    name: "the owner's notification feed",
    route: FEED,
    who: 'owner',
    method: 'GET',
    path: '/api/v1/reminders/notifications',
    roundTrips: NOTIFICATIONS,
    devRoundTrips: 5,
  },
  {
    name: 'a shared-car editor’s notification feed',
    route: FEED,
    who: 'editor',
    method: 'GET',
    path: '/api/v1/reminders/notifications',
    roundTrips: SHARED_NOTIFICATIONS,
    devRoundTrips: 6,
  },
];

let ctx: TestApp | undefined;

beforeEach(() => {
  setSystemTime(NOW);
});

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

type Garage = { app: TestApp; cookies: Record<Who, string>; ids: Record<Who, string> };

async function garage(): Promise<Garage> {
  ctx?.close();
  ctx = await createTestApp();
  const app = ctx;
  await seedCar(app, CAR);
  await seedCar(app, SECOND_CAR);
  const editor: Invitee = await createInvitee(app, 'trips-editor');
  const coOwner: Invitee = await createInvitee(app, 'trips-co-owner');
  await shareCar(app, CAR, editor, 'editor');
  await shareCar(app, CAR, coOwner, 'co_owner');
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone, updated_at)
     VALUES (?, ?, 'Service', 'notification', 'monthly', 1736942400, 1752580800, 'UTC', ?)`,
    [REMINDER, app.user.id, Math.floor(new Date(VERSION).getTime() / 1000)]
  );
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage,
       last_service_odometer, next_due_odometer, start_date, next_due_date, time_zone)
     VALUES (?, ?, 'Oil', 'notification', 'monthly', 'both', 5000, 30000, 35000, 1736942400, 1752580800, 'UTC')`,
    [MILEAGE_REMINDER, app.user.id]
  );
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, end_date, time_zone)
     VALUES (?, ?, 'Last service', 'notification', 'monthly', 1736942400, 1752580800, 1752667200, 'UTC')`,
    [ENDING_REMINDER, app.user.id]
  );
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone)
     VALUES (?, ?, 'No car', 'notification', 'monthly', 1736942400, 1752580800, 'UTC')`,
    [CARLESS_REMINDER, app.user.id]
  );
  for (const reminderId of [REMINDER, MILEAGE_REMINDER, ENDING_REMINDER]) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      reminderId,
      CAR,
    ]);
  }
  await app.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 36500, 1750000000)',
    ['trips-odometer', CAR, app.user.id]
  );
  await app.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id)
     VALUES ('trips-booked', ?, ?, 'maintenance', 1750000000, 4200, 'reminder', ?)`,
    [CAR, app.user.id, MILEAGE_REMINDER]
  );
  for (const person of [app.user.id, editor.id]) {
    await app.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read, created_at)
       VALUES (?, ?, ?, 1752580800, FALSE, 4000)`,
      [`trips-n-${person}`, REMINDER, person]
    );
  }
  return {
    app,
    cookies: { owner: app.cookie, editor: editor.cookie, coOwner: coOwner.cookie },
    ids: { owner: app.user.id, editor: editor.id, coOwner: coOwner.id },
  };
}

function sendTo(server: Server, cookie: string, variant: Variant): Promise<Response> {
  return Promise.resolve(
    server.request(variant.path, {
      method: variant.method,
      headers: {
        Cookie: cookie,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      ...(variant.body && { body: JSON.stringify(variant.body) }),
    })
  );
}

async function traced(target: 'dev' | 'pr', variant: Variant): Promise<QueryTrace> {
  const { app, cookies } = await garage();
  const cookie = cookies[variant.who];
  await traceRequest(() => sendSweepCall(app.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  const server: Server = target === 'dev' ? devApp() : app.app;
  return traceRequest(() => sendTo(server, cookie, variant), variant.method === 'GET');
}

const isControl = (text: string) => /^(begin|commit|rollback|savepoint|release)\b/i.test(text);
const isWrite = (text: string) => /^(insert|update|delete)\b/i.test(text);
const readsPreferences = (text: string) => /"user_preferences"/.test(text);
const readsSession = (text: string) => /from "sessions"/i.test(text);
const readsGrants = (text: string) => /'veh' as k/i.test(text);
const isLock = (text: string) => /^with "locked_0" as /i.test(text);
const readsReminderRow = (text: string) =>
  /^select "reminders"\."id" as r0, .* as actor_enabled, .* as actor_demo/i.test(text);
const readsReminderSnapshot = (text: string) =>
  /^select "reminders"\."id" as r0, .* as actor_enabled, .* as actor_demo, snap\.\* from "reminders" left join \(.*'veh' as k/i.test(
    text
  );
const readsReminderById = (text: string) =>
  /^select .* from "reminders" where "reminders"\."id" = /i.test(text) || readsReminderRow(text);
const checkReads = (variant: Variant): ((text: string) => boolean)[] =>
  variant.route === DELETE
    ? [(text) => readsReminderRow(text) && !readsGrants(text), readsGrants]
    : [readsReminderSnapshot];
const preferenceReads = (trace: QueryTrace) => trace.sql.filter(readsPreferences).length;

function expectSqliteWrite(trace: QueryTrace, variant: Variant, shown: string): void {
  const [session, begin, ...rest] = trace.sql;
  expect(readsSession(session ?? '') && !readsPreferences(session ?? ''), shown).toBe(true);
  expect(begin, shown).toMatch(/^begin immediate\b/i);
  expect(trace.sql.at(-1), shown).toMatch(/^commit\b/i);
  const inside = rest.slice(0, -1);
  expect(inside.filter(isControl), shown).toEqual([]);
  const reads = checkReads(variant);
  expect(
    reads.map((reads, i) => reads(inside[i] ?? '')),
    shown
  ).toEqual(reads.map(() => true));
  expect(inside.filter(readsGrants), shown).toHaveLength(1);
  expect(inside.filter(readsReminderById), shown).toHaveLength(1);
  expect(inside.filter(isWrite).length, shown).toBeGreaterThan(0);
}

const bodyCars = (variant: Variant): string[] =>
  (variant.body as { vehicleIds?: string[] } | undefined)?.vehicleIds ?? [];

function expectPostgresWrite(trace: QueryTrace, variant: Variant, shown: string): void {
  const begin = trace.sql.findIndex((text) => /^begin\b/i.test(text));
  const [session, ...check] = trace.sql.slice(0, begin);
  expect(readsSession(session ?? '') && !readsPreferences(session ?? ''), shown).toBe(true);
  const reads = checkReads(variant);
  expect(check.length, shown).toBe(reads.length);
  expect(
    reads.map((reads, i) => reads(check[i] ?? '')),
    shown
  ).toEqual(reads.map(() => true));
  expect(trace.sql.at(-1), shown).toMatch(/^commit\b/i);
  const [lock, read, ...writes] = trace.sql.slice(begin + 1, -1);
  expect(isLock(lock ?? ''), shown).toBe(true);
  const order = [
    ...(lock ?? '').matchAll(/select 1 from "(\w+)".*? for (key share|no key update|update)\)/g),
  ].map(([, table, strength]) => `${table} ${strength}`);
  const cars = variant.path.includes(CARLESS_REMINDER)
    ? 0
    : new Set([CAR, ...bodyCars(variant)]).size;
  expect(order, shown).toEqual([
    variant.route === DELETE ? 'user_preferences key share' : 'user_preferences update',
    ...Array.from({ length: cars }, () => 'vehicles no key update'),
    'reminders update',
    'reminder_vehicles update',
  ]);
  expect(readsReminderSnapshot(read ?? '') && !isLock(read ?? ''), shown).toBe(true);
  expect(
    writes.filter((text) => !isWrite(text) && !/^select/i.test(text)),
    shown
  ).toEqual([]);
  expect(
    writes.filter((text) => isLock(text) || readsGrants(text)),
    shown
  ).toEqual([]);
  expect(writes.filter(readsReminderById), shown).toEqual([]);
  expect(writes.filter(readsPreferences), shown).toEqual([]);
}

describe('reminder edits, deletes, services and the feed take the measured round trips', () => {
  for (const variant of VARIANTS) {
    test(
      `${variant.name}: ${variant.roundTrips[ENGINE]} round trips on ${ENGINE}, dev takes ${variant.devRoundTrips}`,
      async () => {
        const dev = await traced('dev', variant);
        const pr = await traced('pr', variant);
        const shown = pr.sql.join('\n');
        expect(pr.status, shown).toBe(200);
        expect(dev.status).toBe(200);
        expect(pr.roundTrips, shown).toBe(variant.roundTrips[ENGINE]);
        expect(dev.roundTrips, dev.sql.join('\n')).toBe(variant.devRoundTrips);
        expect(pr.roundTrips, shown).toBeLessThan(dev.roundTrips);
        expect(
          pr.sql.filter((text) => /^savepoint\b/i.test(text)),
          shown
        ).toEqual([]);
        if (!ON_POSTGRES)
          expect(preferenceReads(pr), shown).toBeLessThanOrEqual(preferenceReads(dev));
        if (variant.route === FEED) {
          expect(pr.sql.filter((text) => /from "reminder_notifications"/i.test(text))).toHaveLength(
            1
          );
          return;
        }
        if (ON_POSTGRES) expectPostgresWrite(pr, variant, shown);
        else expectSqliteWrite(pr, variant, shown);
      },
      SETUP_TIMEOUT_MS
    );
  }

  for (const route of [PUT, DELETE, SERVICED, FEED]) {
    test(`the ${route} budget on ${ENGINE} is its worst measured ordinary path`, () => {
      const worst = Math.max(
        ...VARIANTS.filter((variant) => variant.route === route).map(
          (variant) => variant.roundTrips[ENGINE]
        )
      );
      expect(budgets.routes[route][ENGINE]).toBe(worst);
    });
  }
});

describe('a relink locks only the destination cars the caller may write', () => {
  const STRANGER_CAR = 'trips-stranger-car';
  const variant: Variant = {
    name: 'an editor relinking to a car they only view and a car of another account',
    route: PUT,
    who: 'editor',
    method: 'PUT',
    path: reminderPath(),
    body: { vehicleIds: [CAR, SECOND_CAR, STRANGER_CAR] },
    roundTrips: RELINK,
    devRoundTrips: 0,
  };

  async function answer(target: 'dev' | 'pr') {
    const { app, cookies, ids } = await garage();
    const stranger = await createInvitee(app, 'trips-stranger');
    await seedCar(app, STRANGER_CAR, stranger.id);
    await app.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES ('trips-view-share', ?, ?, ?, 'viewer', 'accepted', 'viewer@test.invalid')",
      [SECOND_CAR, app.user.id, ids.editor]
    );
    const server: Server = target === 'dev' ? devApp() : app.app;
    const trace = await traceRequest(() => sendTo(server, cookies.editor, variant), false);
    const res = await sendTo(server, cookies.editor, variant);
    return {
      trace,
      answer: { status: res.status, body: await res.json() },
      stored: await app.sql.all('SELECT * FROM reminder_vehicles ORDER BY reminder_id, vehicle_id'),
    };
  }

  test(
    'the answer and stored links match dev, and no lock is taken on a car the caller may not write',
    async () => {
      const dev = await answer('dev');
      const pr = await answer('pr');
      expect(pr.answer).toEqual(dev.answer);
      expect([403, 404]).toContain(pr.answer.status);
      expect(pr.stored).toEqual(dev.stored);
      const locks = pr.trace.sql.filter(isLock).join('\n');
      expect(locks.match(/from "vehicles"/g)?.length ?? 0, pr.trace.sql.join('\n')).toBe(
        ON_POSTGRES ? 1 : 0
      );
    },
    SETUP_TIMEOUT_MS
  );
});
