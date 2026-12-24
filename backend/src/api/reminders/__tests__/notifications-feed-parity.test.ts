import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Hono } from 'hono';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { countStatements } from '../../../db/statement-count';
import { errorHandler, optionalAuth } from '../../../middleware';
import { routeGuard } from '../../../permissions/route-guard';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { type Members, overrideOn, seedCar, seedMembers } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { routes as reminderRoutes } from '../routes';
import { DEV_REFERENCE_SHA, devNotificationRoutes } from './reference/dev-notifications';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const CAR = 'nfp-car';
const CAR_TWO = 'nfp-car-two';
const STRANGER_CAR = 'nfp-stranger-car';
const FEED = '/api/v1/reminders/notifications';
const DAY_SECONDS = 86_400;
const QUERIES = ['', '?unreadOnly=true', '?unreadOnly=false'];
const HISTORY_LIMIT = CONFIG.validation.reminder.notificationsHistoryLimit;

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/reminders', devNotificationRoutes);

const candidateApp = new Hono();
candidateApp.onError(errorHandler);
candidateApp.use('/api/*', optionalAuth);
candidateApp.use('/api/*', routeGuard);
candidateApp.route('/api/v1/reminders', reminderRoutes);

interface Caller {
  name: string;
  id: string;
  cookie: string;
}

let ctx: TestApp;
let m: Members;
let callers: Caller[];

async function reminder(
  id: string,
  ownerId: string,
  name: string,
  cars: string[],
  category: string | null = null
): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_category) VALUES (?, ?, ?, 'notification', 'monthly', 1704067200, ?)",
    [id, ownerId, name, category]
  );
  for (const car of cars) {
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      car,
    ]);
  }
}

async function notification(
  id: string,
  reminderId: string,
  userId: string,
  createdAt: number,
  read: boolean,
  dueOdometer: number | null = null
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, due_odometer, is_read, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ${read ? 'TRUE' : 'FALSE'}, ?, ?)`,
    [
      id,
      reminderId,
      userId,
      dueOdometer === null ? createdAt + DAY_SECONDS : null,
      dueOdometer,
      createdAt,
      createdAt,
    ]
  );
}

async function seed(): Promise<void> {
  await seedCar(ctx, CAR);
  await seedCar(ctx, CAR_TWO);
  m = await seedMembers(ctx, CAR, 'nfp');
  await seedCar(ctx, STRANGER_CAR, m.stranger.id);
  const owner = ctx.user.id;
  await reminder('nfp-r-own', owner, 'Rotate tires', [CAR]);
  await reminder('nfp-r-fin', owner, 'Loan payment', [CAR], 'financial');
  await reminder('nfp-r-both', owner, 'Wash both', [CAR, CAR_TWO]);
  await reminder('nfp-r-private', owner, 'Private car', [CAR_TWO]);
  await reminder('nfp-r-none', owner, 'No car', []);
  await reminder('nfp-r-stranger', m.stranger.id, 'Stranger oil', [STRANGER_CAR]);
  const base = 1_700_000_000;
  const rows: [string, string, string, number, boolean, number | null][] = [
    ['nfp-n01', 'nfp-r-own', owner, base + 10, false, null],
    ['nfp-n02', 'nfp-r-own', owner, base + 9, true, null],
    ['nfp-n03', 'nfp-r-fin', owner, base + 8, false, null],
    ['nfp-n04', 'nfp-r-both', owner, base + 7, true, 35_000],
    ['nfp-n05', 'nfp-r-none', owner, base + 6, false, null],
    ['nfp-n06', 'nfp-r-private', owner, base + 5, false, null],
    ['nfp-n11', 'nfp-r-own', m.viewer.id, base + 20, false, null],
    ['nfp-n12', 'nfp-r-fin', m.viewer.id, base + 19, true, null],
    ['nfp-n13', 'nfp-r-both', m.viewer.id, base + 18, false, null],
    ['nfp-n14', 'nfp-r-private', m.viewer.id, base + 17, true, null],
    ['nfp-n21', 'nfp-r-own', m.coOwner.id, base + 30, true, null],
    ['nfp-n22', 'nfp-r-fin', m.coOwner.id, base + 29, false, null],
    ['nfp-n23', 'nfp-r-both', m.coOwner.id, base + 28, false, 40_000],
    ['nfp-n31', 'nfp-r-own', m.editor.id, base + 40, false, null],
    ['nfp-n32', 'nfp-r-fin', m.editor.id, base + 39, false, null],
    ['nfp-n41', 'nfp-r-stranger', m.stranger.id, base + 50, false, null],
    ['nfp-n42', 'nfp-r-stranger', m.stranger.id, base + 49, true, null],
  ];
  for (const row of rows) await notification(...row);
  const empty = await createInvitee(ctx, 'nfp-empty');
  callers = [
    { name: 'owner', id: owner, cookie: ctx.cookie },
    { name: 'viewer', id: m.viewer.id, cookie: m.viewer.cookie },
    { name: 'coOwner', id: m.coOwner.id, cookie: m.coOwner.cookie },
    { name: 'editor', id: m.editor.id, cookie: m.editor.cookie },
    { name: 'stranger', id: m.stranger.id, cookie: m.stranger.cookie },
    { name: 'empty', id: empty.id, cookie: empty.cookie },
  ];
}

async function bodies(app: { request: TestApp['app']['request'] }, cookie: string, path: string) {
  const res = await app.request(path, { headers: { cookie } });
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    body: await res.text(),
  };
}

async function response(app: Hono, cookie: string, path: string) {
  const res = await app.request(path, { headers: { cookie } });
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: await res.text(),
  };
}

async function expectParity(who: Caller[] = callers): Promise<void> {
  for (const caller of who) {
    for (const query of QUERIES) {
      const path = `${FEED}${query}`;
      const expected = await bodies(referenceApp, caller.cookie, path);
      const actual = await bodies(ctx.app, caller.cookie, path);
      expect({ who: caller.name, query, ...actual }).toEqual({
        who: caller.name,
        query,
        ...expected,
      });
    }
  }
}

type Row = {
  id: string;
  reminderId: string;
  userId: string;
  isRead: boolean;
  reminderName: string | null;
};

async function feed(cookie: string, query = ''): Promise<Row[]> {
  const res = await ctx.app.request(`${FEED}${query}`, { headers: { cookie } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Row[] }).data;
}

beforeEach(async () => {
  setSystemTime(NOW);
  ctx = await createTestApp();
  await seed();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  ctx.close();
  setSystemTime();
});

describe('GET /reminders/notifications matches dev byte for byte', () => {
  test('the reference is pinned to a dev commit', () => {
    expect(DEV_REFERENCE_SHA).toMatch(/^[0-9a-f]{40}$/);
  });

  test('owner, members, a stranger and an account with no items, for every unreadOnly value', async () => {
    await expectParity();
    expect(await feed(callerNamed('empty').cookie)).toEqual([]);
    const owner = await feed(ctx.cookie);
    expect(owner.map((r) => [r.id, r.isRead, r.reminderName])).toEqual([
      ['nfp-n01', false, 'Rotate tires'],
      ['nfp-n02', true, 'Rotate tires'],
      ['nfp-n03', false, 'Loan payment'],
      ['nfp-n04', true, 'Wash both'],
      ['nfp-n05', false, 'No car'],
      ['nfp-n06', false, 'Private car'],
    ]);
    expect((await feed(ctx.cookie, '?unreadOnly=true')).map((r) => r.id)).toEqual([
      'nfp-n01',
      'nfp-n03',
      'nfp-n05',
      'nfp-n06',
    ]);
  });

  test("no caller sees another account's items", async () => {
    for (const caller of callers) {
      const owners = (await feed(caller.cookie)).map((r) => r.userId);
      expect(
        owners.filter((id) => id !== caller.id),
        caller.name
      ).toEqual([]);
    }
    expect((await feed(m.stranger.cookie)).map((r) => r.id)).toEqual(['nfp-n41', 'nfp-n42']);
    expect((await feed(ctx.cookie)).some((r) => r.reminderId === 'nfp-r-stranger')).toBe(false);
  });

  test("members see a reminder's name only while they can read it", async () => {
    const names = async (cookie: string) =>
      Object.fromEntries((await feed(cookie)).map((r) => [r.id, r.reminderName]));
    expect(await names(m.viewer.cookie)).toEqual({
      'nfp-n11': 'Rotate tires',
      'nfp-n12': null,
      'nfp-n13': 'Wash both',
      'nfp-n14': null,
    });
    expect(await names(m.coOwner.cookie)).toEqual({
      'nfp-n21': 'Rotate tires',
      'nfp-n22': 'Loan payment',
      'nfp-n23': 'Wash both',
    });
  });

  test('after a read denial and a revoked share', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [m.viewer.id]);
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
      m.viewer.id,
      CAR,
    ]);
    await expectParity();
    expect((await feed(m.editor.cookie)).map((r) => r.reminderName)).toEqual([null, null]);
    expect((await feed(m.viewer.cookie)).every((r) => r.reminderName === null)).toBe(true);
  });

  test('after the reminders are marked read', async () => {
    await ctx.sql.run('UPDATE reminder_notifications SET is_read = TRUE WHERE user_id = ?', [
      ctx.user.id,
    ]);
    await expectParity();
    expect(await feed(ctx.cookie, '?unreadOnly=true')).toEqual([]);
  });

  test('items created in the same second are ordered by id, newest id first', async () => {
    const tie = 1_800_000_000;
    for (const [id, reminderId] of [
      ['nfp-t-b', 'nfp-r-own'],
      ['nfp-t-c', 'nfp-r-fin'],
      ['nfp-t-a', 'nfp-r-both'],
    ] as const) {
      await notification(id, reminderId, ctx.user.id, tie, false);
    }
    const rows = await feed(ctx.cookie);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(['nfp-t-c', 'nfp-t-b', 'nfp-t-a']);
    const expected = await bodies(referenceApp, ctx.cookie, FEED);
    const actual = await bodies(ctx.app, ctx.cookie, FEED);
    const reference = JSON.parse(expected.body) as { data: Row[] };
    expect(JSON.stringify(reference)).toBe(expected.body);
    const tied = reference.data.slice(0, 3);
    expect(tied.map((r) => r.id).sort()).toEqual(['nfp-t-a', 'nfp-t-b', 'nfp-t-c']);
    reference.data.splice(0, 3, ...[...tied].sort((a, b) => b.id.localeCompare(a.id)));
    expect(actual).toEqual({ ...expected, body: JSON.stringify(reference) });
  });
});

describe('GET /reminders/notifications headers match dev', () => {
  test('the route sets the same headers as dev for every caller and unreadOnly value', async () => {
    for (const caller of callers) {
      for (const query of QUERIES) {
        const path = `${FEED}${query}`;
        const expected = await response(referenceApp, caller.cookie, path);
        const actual = await response(candidateApp, caller.cookie, path);
        expect({ who: caller.name, query, ...actual }).toEqual({
          who: caller.name,
          query,
          ...expected,
        });
      }
    }
  });

  test('the full app adds no unread count header', async () => {
    const res = await ctx.app.request(FEED, { headers: { cookie: ctx.cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-unread-count')).toBeNull();
  });
});

describe('ReminderRepository.findNotificationFeed', () => {
  test("reads the caller's items with each reminder and its cars in one statement", async () => {
    const { result, statements } = await countStatements(() =>
      repos().reminders.findNotificationFeed(m.viewer.id)
    );
    expect(statements).toBe(1);
    expect(
      result.map((row) => [row.notification.id, row.reminder?.name, row.vehicleIds.sort()])
    ).toEqual([
      ['nfp-n11', 'Rotate tires', [CAR]],
      ['nfp-n12', 'Loan payment', [CAR]],
      ['nfp-n13', 'Wash both', [CAR, CAR_TWO].sort()],
      ['nfp-n14', 'Private car', [CAR_TWO]],
    ]);
  });

  test('keeps only unread items when asked, still in one statement', async () => {
    const { result, statements } = await countStatements(() =>
      repos().reminders.findNotificationFeed(ctx.user.id, true)
    );
    expect(statements).toBe(1);
    expect(result.map((row) => [row.notification.id, row.notification.isRead])).toEqual([
      ['nfp-n01', false],
      ['nfp-n03', false],
      ['nfp-n05', false],
      ['nfp-n06', false],
    ]);
    expect(result.find((row) => row.notification.id === 'nfp-n05')?.vehicleIds).toEqual([]);
  });

  test('returns nothing for an account with no items, in one statement', async () => {
    const { result, statements } = await countStatements(() =>
      repos().reminders.findNotificationFeed(callerNamed('empty').id)
    );
    expect(statements).toBe(1);
    expect(result).toEqual([]);
  });

  test('stops at the history limit', async () => {
    const empty = callerNamed('empty');
    for (let i = 0; i < HISTORY_LIMIT + 1; i++) {
      await notification(`nfp-many-${i}`, 'nfp-r-own', empty.id, 1_700_000_000 + i, false);
    }
    const rows = await repos().reminders.findNotificationFeed(empty.id);
    expect(rows).toHaveLength(HISTORY_LIMIT);
    expect(rows[0]?.notification.id).toBe(`nfp-many-${HISTORY_LIMIT}`);
  });
});

describe('GET /reminders/notifications round trips', () => {
  test('the owner reads every item and its name in one statement after the session', async () => {
    const trace = await traceRequest(async () =>
      ctx.app.request(FEED, { headers: { cookie: ctx.cookie } })
    );
    expect(trace.status).toBe(200);
    expect(trace.roundTrips).toBe(2);
    const feedReads = trace.sql.filter((text) => /from "reminder_notifications"/i.test(text));
    expect(feedReads).toHaveLength(1);
    expect(feedReads[0]).not.toMatch(/over \(\)/i);
    expect(feedReads[0]).toMatch(/"reminder_vehicles"/);
    expect(feedReads[0]).toMatch(/join "reminders"/i);
  });

  test("a member's names come from one grant read over every shared car", async () => {
    const trace = await traceRequest(async () =>
      ctx.app.request(FEED, { headers: { cookie: m.viewer.cookie } })
    );
    expect(trace.status).toBe(200);
    expect(trace.roundTrips).toBe(3);
  });
});

function callerNamed(name: string): Caller {
  const caller = callers.find((c) => c.name === name);
  if (!caller) throw new Error(`no caller ${name}`);
  return caller;
}
