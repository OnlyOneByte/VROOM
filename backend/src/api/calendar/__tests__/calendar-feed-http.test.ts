import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import {
  calendarFeeds,
  insuranceClaims,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  nextInsuranceTermVehiclePosition,
  reminders,
  reminderVehicles,
  users,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { errorHandler } from '../../../middleware';
import { assignServerRole } from '../../../permissions/grants';
import { seedGarage } from '../../../scripts/seed';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { routes as calendarRoutes } from '../routes';
import { devFeedRoutes } from './reference/feed-dev';

const db = () => appContext().asyncDb;

const FROZEN_NOW = new Date('2025-03-01T09:00:00.000Z');
const SHARED_DAY = new Date('2025-03-10T12:00:00.000Z');

let ctx: TestApp;
let visitor = 0;

interface FeedResponse {
  feed: { options: Record<string, boolean>; createdAt: string; lastUsedAt: string | null } | null;
  path?: string;
}

async function seedReminder(userId: string, name: string, vehicleId: string): Promise<void> {
  const due = new Date();
  due.setUTCDate(due.getUTCDate() + 10);
  const [row] = await db()
    .insert(reminders)
    .values({
      userId,
      name,
      type: 'expense',
      frequency: 'monthly',
      startDate: new Date(),
      nextDueDate: due,
      expenseAmount: 4500,
      expenseCategory: 'maintenance',
    })
    .returning();
  await db().insert(reminderVehicles).values({ reminderId: row.id, vehicleId });
}

async function ownGarage(userId: string): Promise<void> {
  await seedGarage(userId);
  const cars = await db().select().from(vehicles).where(eq(vehicles.userId, userId));
  const car = cars.find((v) => v.nickname === 'Daily Driver') ?? cars[0];
  await seedReminder(userId, 'Oil change', car.id);
}

async function fetchFeed(path: string, ip = `198.51.100.${++visitor}`): Promise<Response> {
  const url = path.startsWith('/api/') ? path : `/api/v1${path}`;
  return await ctx.app.request(url, {}, socketFrom(ip));
}

async function createFeed(options?: Record<string, boolean | string>): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/calendar/feed', options ? { options } : {});
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<FeedResponse>>(res)).data.path as string;
}

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

describe('the calendar feed link', () => {
  test('is shown once, and only its hash is stored', async () => {
    const path = await createFeed();
    const token = path.match(/feed\/(.+)\.ics$/)?.[1] ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const status = await json<DataEnvelope<FeedResponse>>(
      await ctx.authed('GET', '/api/v1/calendar/feed')
    );
    expect(status.data.feed?.options).toEqual({
      reminders: true,
      insurance: true,
      loans: true,
      vehicleNames: false,
      amounts: false,
    });
    expect(JSON.stringify(status)).not.toContain(token);
    const rows = await ctx.sql.all('SELECT * FROM calendar_feeds');
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  test('serves the user’s reminders, insurance renewals and loan payments as ICS', async () => {
    await ownGarage(ctx.user.id);
    const res = await fetchFeed(await createFeed());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    expect(res.headers.get('set-cookie')).toBeNull();
    const ics = await res.text();
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('SUMMARY:Reminder: Oil change\r\n');
    expect(ics).toContain('SUMMARY:Insurance renews: State Farm\r\n');
    expect(ics).toContain('SUMMARY:Loan payment\r\n');
  });

  test('a daily-interest loan’s payments start on its first payment date', async () => {
    await ownGarage(ctx.user.id);
    const day = (offset: number) => {
      const date = new Date();
      date.setUTCHours(12, 0, 0, 0);
      date.setUTCDate(date.getUTCDate() + offset);
      return date;
    };
    const first = day(40);
    await db()
      .update(vehicleFinancing)
      .set({
        interestMethod: 'daily_simple',
        startDate: day(-30),
        firstPaymentDate: first,
        paymentDayOfMonth: 1,
        paymentFrequency: 'monthly',
        endDate: null,
      })
      .where(eq(vehicleFinancing.isActive, true));
    const ics = await (await fetchFeed(await createFeed())).text();
    const dues = [...ics.matchAll(/UID:loan-.+-(\d{8})@vroom/g)].map((m) => m[1]);
    expect(dues.length).toBeGreaterThan(0);
    expect(dues.sort()[0]).toBe(first.toISOString().slice(0, 10).replace(/-/g, ''));
  });

  test('carries no vehicle name or amount unless the user opts in', async () => {
    await ownGarage(ctx.user.id);
    const plain = await (await fetchFeed(await createFeed())).text();
    expect(plain).not.toMatch(/Daily Driver|Weekend Car|\$/);

    await ctx.authed('PUT', '/api/v1/calendar/feed', {
      options: { vehicleNames: true, amounts: true, insurance: false },
    });
    const rich = await (await fetchFeed(await createFeed())).text();
    expect(rich).toContain('Reminder: Oil change · Daily Driver · $45.00');
    expect(rich).toContain('Loan payment · Daily Driver · $372.86');
    expect(rich).not.toContain('Insurance renews');
  });

  test('amounts follow the locale the link was made in, and an unknown locale is refused', async () => {
    await ownGarage(ctx.user.id);
    await createFeed();
    await ctx.authed('PUT', '/api/v1/calendar/feed', {
      options: { amounts: true, locale: 'de-DE' },
    });
    const ics = (await (await fetchFeed(await createFeed())).text()).replace(/\s/g, ' ');
    expect(ics).toMatch(/Reminder: Oil change · 45\\?,00 \$/);

    const refused = await ctx.authed('PUT', '/api/v1/calendar/feed', {
      options: { locale: 'not a locale!' },
    });
    expect(refused.status).toBe(400);
  });

  test('a new link kills the old one, and turning it off kills both', async () => {
    const first = await createFeed();
    const second = await createFeed();
    expect((await fetchFeed(first)).status).toBe(404);
    expect((await fetchFeed(second)).status).toBe(200);

    expect((await ctx.authed('DELETE', '/api/v1/calendar/feed')).status).toBe(200);
    expect((await fetchFeed(second)).status).toBe(404);
    const status = await json<DataEnvelope<FeedResponse>>(
      await ctx.authed('GET', '/api/v1/calendar/feed')
    );
    expect(status.data.feed).toBeNull();
  });

  test('a fetch marks the link used; a disabled owner’s link is a 404 and stays unmarked', async () => {
    const path = await createFeed();
    const lastUsed = async () =>
      (await db().select().from(calendarFeeds).where(eq(calendarFeeds.userId, ctx.user.id)))[0]
        ?.lastUsedAt ?? null;
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, ctx.user.id));
    expect((await fetchFeed(path)).status).toBe(404);
    expect(await lastUsed()).toBeNull();

    await db().update(users).set({ disabledAt: null }).where(eq(users.id, ctx.user.id));
    expect((await fetchFeed(path)).status).toBe(200);
    expect(await lastUsed()).toBeInstanceOf(Date);
  });

  test('a made-up, malformed or other-shaped token is a plain 404', async () => {
    await createFeed();
    for (const file of [
      `${'A'.repeat(43)}.ics`,
      'short.ics',
      `${'A'.repeat(43)}.txt`,
      '..%2F.ics',
    ]) {
      const res = await fetchFeed(`/api/v1/calendar/feed/${file}`);
      expect(`${file} ${res.status}`).toBe(`${file} 404`);
    }
  });

  test('one user’s link never shows another user’s data, shared cars included', async () => {
    const otherId = 'calendar-other-user';
    await db()
      .insert(users)
      .values({ id: otherId, email: 'other@example.com', displayName: 'Other' });
    await assignServerRole(appContext().asyncDb, otherId, 'member');
    await ownGarage(otherId);
    await db()
      .update(reminders)
      .set({ name: 'Secret service' })
      .where(eq(reminders.userId, otherId));
    const [theirCar] = await db().select().from(vehicles).where(eq(vehicles.userId, otherId));
    await ctx.sql.run(
      `INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status)
       VALUES ('share-1', ?, ?, ?, 'viewer', 'accepted')`,
      [theirCar.id, otherId, ctx.user.id]
    );

    const mine = await (await fetchFeed(await createFeed({ vehicleNames: true }))).text();
    expect(mine).not.toContain('Secret service');
    expect(mine).not.toContain('Insurance renews');
    expect(mine).not.toContain('Loan payment');

    const theirs = await requestAs(ctx, otherId);
    const theirPath = (
      await json<DataEnvelope<FeedResponse>>(
        await theirs.request('POST', '/api/v1/calendar/feed', {})
      )
    ).data.path as string;
    const theirFeed = await (await fetchFeed(theirPath)).text();
    expect(theirFeed).toContain('Secret service');
    await theirs.request('DELETE', '/api/v1/calendar/feed');
    expect(
      await db().select().from(calendarFeeds).where(eq(calendarFeeds.userId, ctx.user.id))
    ).toHaveLength(1);
  });

  test('the settings routes need a session; the link alone cannot manage the feed', async () => {
    const path = await createFeed();
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const res = await ctx.anon(
        method,
        '/api/v1/calendar/feed',
        method === 'GET' ? undefined : {}
      );
      expect(`${method} ${res.status}`).toBe(`${method} 401`);
    }
    expect((await fetchFeed(path)).status).toBe(200);
  });

  test('fetching the feed is rate-limited per client', async () => {
    const path = await createFeed();
    const statuses: number[] = [];
    for (let i = 0; i <= CONFIG.rateLimit.calendar.limit; i++) {
      statuses.push((await fetchFeed(path, '203.0.113.77')).status);
    }
    expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  test('the feed is served with no referrer, whatever the app-wide headers say', async () => {
    const res = await fetchFeed(await createFeed());
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const other = await ctx.authed('GET', '/api/v1/calendar/feed');
    expect(other.headers.get('referrer-policy')).not.toBe('no-referrer');
  });

  test('two first-time creates at once both succeed and leave one feed', async () => {
    const [a, b] = await Promise.all([
      ctx.authed('POST', '/api/v1/calendar/feed', {}),
      ctx.authed('POST', '/api/v1/calendar/feed', {}),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(await ctx.sql.get('SELECT COUNT(*) AS n FROM calendar_feeds')).toEqual({ n: 1 });
  });

  test('events fall on the user’s own calendar day, given their time zone', async () => {
    const [car] = await db()
      .insert(vehicles)
      .values({ userId: ctx.user.id, make: 'Kia', model: 'Niro', year: 2022 })
      .returning();
    const due = new Date('2027-01-10T12:00:00+13:00');
    const [row] = await db()
      .insert(reminders)
      .values({
        userId: ctx.user.id,
        name: 'Warrant of fitness',
        type: 'notification',
        frequency: 'yearly',
        startDate: new Date(),
        nextDueDate: due,
      })
      .returning();
    await db().insert(reminderVehicles).values({ reminderId: row.id, vehicleId: car.id });
    const local = await (
      await fetchFeed(await createFeed({ timeZone: 'Pacific/Auckland' }))
    ).text();
    expect(local).toContain('DTSTART;VALUE=DATE:20270110');
    const bad = await ctx.authed('PUT', '/api/v1/calendar/feed', {
      options: { timeZone: 'Mars/Base' },
    });
    expect(bad.status).toBe(400);
  });

  test('an insurance term renewing today stays in the feed at UTC+14', async () => {
    await ownGarage(ctx.user.id);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Pacific/Kiritimati' });
    await ctx.sql.run(
      `UPDATE insurance_terms SET end_date = ? WHERE policy_id IN (SELECT id FROM insurance_policies WHERE user_id = ? AND company = 'State Farm')`,
      [Math.floor(new Date(`${today}T12:00:00+14:00`).getTime() / 1000), ctx.user.id]
    );
    const ics = await (
      await fetchFeed(await createFeed({ timeZone: 'Pacific/Kiritimati' }))
    ).text();
    expect(ics).toContain(`DTSTART;VALUE=DATE:${today.replace(/-/g, '')}\r\nDTEND`);
    expect(ics).toContain('Insurance renews: State Farm');
  });

  test('the request log shows the feed path with the token redacted', async () => {
    const path = await createFeed();
    const token = path.match(/feed\/(.+)\.ics$/)?.[1] ?? '';
    const log = spyOn(console, 'log');
    try {
      await fetchFeed(path);
      await fetchFeed(path.toUpperCase());
      await fetchFeed(path.replace('/feed/', '//feed//'));
      await fetchFeed(path.replace('/feed/', '/%66eed/'));
      const lines = log.mock.calls.map((call) => call.join(' '));
      expect(lines.some((line) => line.includes('/calendar/feed/[redacted]'))).toBe(true);
      expect(lines.some((line) => line.includes(token))).toBe(false);
      expect(lines.some((line) => line.toLowerCase().includes(token.toLowerCase()))).toBe(false);
    } finally {
      log.mockRestore();
    }
  });

  test('a percent-escaped link is a 404 and never reaches the log', async () => {
    const path = await createFeed();
    const token = path.match(/feed\/(.+)\.ics$/)?.[1] ?? '';
    const hex = (char: string) => `%${char.charCodeAt(0).toString(16)}`;
    const log = spyOn(console, 'log');
    try {
      for (const variant of [
        path.replace('/calendar/', '/%63alendar/'),
        path.replace('/calendar/', '/%2563alendar/'),
        `/api${path}`,
        `/api${path.replace('/calendar/', '/%63alendar/')}`,
        `/api${path.replace('.ics', '%0A.ics')}`,
        `/api${path.replace('/calendar/', '/cal%09endar/')}`,
        ...['%09', '%0A', '%20', '%2F'].flatMap((split) => {
          const broken = path.replace(token, `${token.slice(0, 21)}${split}${token.slice(21)}`);
          return [broken, `/api${broken}`];
        }),
        path.replace(token, `${token.slice(0, 21)}${hex(token[21])}${token.slice(22)}`),
        path.replace(token, `${token.slice(0, 21)}%25${hex(token[21]).slice(1)}${token.slice(22)}`),
      ]) {
        const res = await fetchFeed(variant);
        expect(`${variant.length} ${res.status}`).toBe(`${variant.length} 404`);
      }
      const lines = log.mock.calls.map((call) => call.join(' '));
      for (const piece of [token.slice(0, 20), token.slice(12, 32), token.slice(-20)]) {
        expect(lines.some((line) => line.includes(piece))).toBe(false);
      }
    } finally {
      log.mockRestore();
    }
  });
});

async function rekeySeededTerm(company: string, id: string): Promise<void> {
  const [found] = await db()
    .select({ term: insuranceTerms })
    .from(insuranceTerms)
    .innerJoin(insurancePolicies, eq(insuranceTerms.policyId, insurancePolicies.id))
    .where(and(eq(insurancePolicies.userId, ctx.user.id), eq(insurancePolicies.company, company)));
  if (!found) throw new Error(`The seed has no ${company} term`);
  const old = found.term.id;
  await db()
    .insert(insuranceTerms)
    .values({ ...found.term, id });
  await db()
    .update(insuranceTermVehicles)
    .set({ termId: id })
    .where(eq(insuranceTermVehicles.termId, old));
  await db().update(insuranceClaims).set({ termId: id }).where(eq(insuranceClaims.termId, old));
  await db().delete(insuranceTerms).where(eq(insuranceTerms.id, old));
}

async function seedFixedGarage(): Promise<void> {
  await seedGarage(ctx.user.id);
  const cars = await db().select().from(vehicles).where(eq(vehicles.userId, ctx.user.id));
  const daily = cars.find((v) => v.nickname === 'Daily Driver');
  await db()
    .insert(reminders)
    .values({
      id: 'oil-change',
      userId: ctx.user.id,
      name: 'Oil change',
      type: 'expense',
      frequency: 'monthly',
      startDate: FROZEN_NOW,
      nextDueDate: new Date(FROZEN_NOW.getTime() + 10 * 86_400_000),
      expenseAmount: 4500,
      expenseCategory: 'maintenance',
    });
  await db()
    .insert(reminderVehicles)
    .values({ reminderId: 'oil-change', vehicleId: daily?.id ?? '' });
  await rekeySeededTerm('State Farm', 'term-state-farm');
  await rekeySeededTerm('Geico', 'term-geico');
  await db()
    .update(vehicleFinancing)
    .set({ id: 'loan-daily-driver' })
    .where(eq(vehicleFinancing.vehicleId, daily?.id ?? ''));
}

async function seedSameDayRecords(): Promise<void> {
  const [car] = await db()
    .insert(vehicles)
    .values({ userId: ctx.user.id, make: 'Kia', model: 'Niro', year: 2022 })
    .returning();
  const carId = car?.id ?? '';
  const tieReminder = async (id: string, createdAt: Date) => {
    await db().insert(reminders).values({
      id,
      userId: ctx.user.id,
      name: id,
      type: 'notification',
      frequency: 'yearly',
      startDate: SHARED_DAY,
      nextDueDate: SHARED_DAY,
      createdAt,
    });
    await db().insert(reminderVehicles).values({ reminderId: id, vehicleId: carId });
  };
  const tieRenewal = async (id: string, createdAt: Date) => {
    const [policy] = await db()
      .insert(insurancePolicies)
      .values({ userId: ctx.user.id, company: 'Acme' })
      .returning();
    await db()
      .insert(insuranceTerms)
      .values({
        id,
        policyId: policy?.id ?? '',
        startDate: new Date('2024-03-10T12:00:00.000Z'),
        endDate: SHARED_DAY,
        createdAt,
      });
    await db().insert(insuranceTermVehicles).values({ termId: id, vehicleId: carId });
  };
  await tieRenewal('term-made-third', new Date('2024-03-01T00:00:00.000Z'));
  await db()
    .insert(vehicleFinancing)
    .values({
      id: 'loan-made-second',
      vehicleId: carId,
      provider: 'Bank',
      originalAmount: 1_200_000,
      termMonths: 1,
      startDate: new Date('2025-02-10T12:00:00.000Z'),
      paymentAmount: 1_200_000,
      createdAt: new Date('2024-02-01T00:00:00.000Z'),
    });
  await tieReminder('zz-made-first', new Date('2024-01-01T00:00:00.000Z'));
  const madeLast = new Date('2024-04-01T00:00:00.000Z');
  await tieRenewal('zz-made-last', madeLast);
  await tieReminder('bb-made-last', madeLast);
  await tieReminder('aa-made-last', madeLast);
}

const VAN_THEN_CAR = ['z-van', 'a-car'];

async function seedVanAndCar(): Promise<void> {
  await db()
    .insert(vehicles)
    .values([
      {
        id: 'z-van',
        userId: ctx.user.id,
        make: 'Ford',
        model: 'Transit',
        year: 2020,
        nickname: 'Van',
      },
      { id: 'a-car', userId: ctx.user.id, make: 'Kia', model: 'Niro', year: 2022, nickname: 'Car' },
    ]);
}

const nth = (i: number) => String(i).padStart(3, '0');

async function seedSharedRenewals(count: number): Promise<void> {
  const [policy] = await db()
    .insert(insurancePolicies)
    .values({ userId: ctx.user.id, company: 'Acme' })
    .returning();
  for (let i = 0; i < count; i++) {
    await db()
      .insert(insuranceTerms)
      .values({
        id: `term-${nth(i)}`,
        policyId: policy?.id ?? '',
        startDate: new Date(Date.UTC(2024, 3, 1 + i, 12)),
        endDate: new Date(Date.UTC(2025, 3, 1 + i, 12)),
      });
    for (const vehicleId of VAN_THEN_CAR) {
      await db()
        .insert(insuranceTermVehicles)
        .values({
          termId: `term-${nth(i)}`,
          vehicleId,
          position: nextInsuranceTermVehiclePosition,
        });
    }
  }
}

async function seedSharedReminders(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const due = new Date(Date.UTC(2025, 5, 1 + i, 12));
    await db()
      .insert(reminders)
      .values({
        id: `shared-${nth(i)}`,
        userId: ctx.user.id,
        name: `Shared ${nth(i)}`,
        type: 'notification',
        frequency: 'yearly',
        startDate: due,
        nextDueDate: due,
      });
    for (const vehicleId of VAN_THEN_CAR) {
      await db()
        .insert(reminderVehicles)
        .values({ reminderId: `shared-${nth(i)}`, vehicleId });
    }
  }
}

const CAR_ID_BY_NAME = new Map(VAN_THEN_CAR.map((id) => [id === 'z-van' ? 'Van' : 'Car', id]));

const CARS_IN_ID_ORDER = 'Car\\, Van';

function withCarsInIdOrder(ics: string): string {
  return ics.replace(/^(SUMMARY:.+? · )(.+)$/gm, (line, head: string, list: string) => {
    const names = list.split('\\, ');
    if (names.length < 2 || !names.every((name) => CAR_ID_BY_NAME.has(name))) return line;
    const idOf = (name: string) => CAR_ID_BY_NAME.get(name) ?? '';
    const sorted = [...names].sort((a, b) => (idOf(a) < idOf(b) ? -1 : 1));
    return `${head}${sorted.join('\\, ')}`;
  });
}

async function crowdLinkTables(links: number): Promise<void> {
  const ownerId = 'crowd-owner';
  await db()
    .insert(users)
    .values({ id: ownerId, email: 'crowd@example.com', displayName: 'Crowd' });
  await db()
    .insert(vehicles)
    .values({ id: 'crowd-car', userId: ownerId, make: 'Fiat', model: 'Uno', year: 2001 });
  const [policy] = await db()
    .insert(insurancePolicies)
    .values({ userId: ownerId, company: 'Crowd' })
    .returning();
  for (let start = 0; start < links; start += 250) {
    const ids = Array.from(
      { length: Math.min(250, links - start) },
      (_, i) => `crowd-${start + i}`
    );
    await db()
      .insert(reminders)
      .values(
        ids.map((id) => ({
          id,
          userId: ownerId,
          name: id,
          type: 'notification',
          frequency: 'yearly',
          startDate: SHARED_DAY,
          nextDueDate: SHARED_DAY,
        }))
      );
    await db()
      .insert(reminderVehicles)
      .values(ids.map((id) => ({ reminderId: id, vehicleId: 'crowd-car' })));
    await db()
      .insert(insuranceTerms)
      .values(
        ids.map((id) => ({
          id,
          policyId: policy?.id ?? '',
          startDate: new Date('2024-03-10T12:00:00.000Z'),
          endDate: SHARED_DAY,
        }))
      );
    await db()
      .insert(insuranceTermVehicles)
      .values(ids.map((id) => ({ termId: id, vehicleId: 'crowd-car' })));
  }
}

async function seedDailyRemindersPastTheStepCap(): Promise<void> {
  const ids = [
    ...Array.from({ length: 165 }, (_, i) => `a${String(i).padStart(3, '0')}`),
    '\uFF21-daily',
    '\u{1F697}-daily',
  ];
  await db()
    .insert(reminders)
    .values(
      ids.map((id) => ({
        id,
        userId: ctx.user.id,
        name: id,
        type: 'notification',
        frequency: 'custom',
        intervalValue: 1,
        intervalUnit: 'day',
        startDate: SHARED_DAY,
        nextDueDate: SHARED_DAY,
      }))
    );
}

const summariesOf = (ics: string) => [
  ...new Set([...ics.matchAll(/SUMMARY:(.+)\r\n/g)].map((m) => m[1])),
];

const eventBlocks = (ics: string) => ics.match(/BEGIN:VEVENT\r\n[\s\S]*?END:VEVENT\r\n/g) ?? [];

const uidOf = (block: string) => /UID:(.+)\r\n/.exec(block)?.[1] ?? '';

const startOf = (block: string) => /DTSTART;VALUE=DATE:(\d{8})\r\n/.exec(block)?.[1] ?? '';

const sourceIdOf = (uid: string) => /^(?:reminder|insurance|loan)-(.+)-\d{8}@vroom$/.exec(uid)?.[1];

const dayUids = (ics: string, day: string) =>
  [...ics.matchAll(/UID:(.+)\r\n/g)].map((m) => m[1]).filter((uid) => uid.includes(`-${day}@`));

async function creationTimesById(): Promise<Map<string, number>> {
  const owned = [
    ...(await db()
      .select({ id: reminders.id, createdAt: reminders.createdAt })
      .from(reminders)
      .where(eq(reminders.userId, ctx.user.id))),
    ...(await db()
      .select({ id: insuranceTerms.id, createdAt: insuranceTerms.createdAt })
      .from(insuranceTerms)
      .innerJoin(insurancePolicies, eq(insuranceTerms.policyId, insurancePolicies.id))
      .where(eq(insurancePolicies.userId, ctx.user.id))),
    ...(await db()
      .select({ id: vehicleFinancing.id, createdAt: vehicleFinancing.createdAt })
      .from(vehicleFinancing)
      .innerJoin(vehicles, eq(vehicleFinancing.vehicleId, vehicles.id))
      .where(eq(vehicles.userId, ctx.user.id))),
  ];
  return new Map(owned.map((row) => [row.id, row.createdAt?.getTime() ?? 0]));
}

function withSameDayTiesByCreation(ics: string, createdAt: Map<string, number>): string {
  const keyOf = (block: string) => {
    const uid = uidOf(block);
    const id = sourceIdOf(uid);
    if (id === undefined || !createdAt.has(id)) throw new Error(`No source record for ${uid}`);
    return { day: startOf(block), created: createdAt.get(id) ?? 0, id, uid };
  };
  const blocks = eventBlocks(ics).map((block) => ({ block, key: keyOf(block) }));
  const reordered = [...blocks].sort(
    (a, b) =>
      a.key.day.localeCompare(b.key.day) ||
      a.key.created - b.key.created ||
      a.key.id.localeCompare(b.key.id) ||
      a.key.uid.localeCompare(b.key.uid)
  );
  const head = ics.slice(0, ics.indexOf('BEGIN:VEVENT'));
  const tail = ics.slice(ics.lastIndexOf('END:VEVENT\r\n') + 'END:VEVENT\r\n'.length);
  return `${head}${reordered.map((entry) => entry.block).join('')}${tail}`;
}

const feedHarness = (feedRoutes: Hono) =>
  new Hono().onError(errorHandler).route('/api/v1/calendar', feedRoutes);

const DEV_FEED = feedHarness(devFeedRoutes);
const NEW_FEED = feedHarness(calendarRoutes);

interface FeedAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  lastUsedAt: number | null;
}

async function answerFrom(harness: Hono, path: string): Promise<FeedAnswer> {
  await db().update(calendarFeeds).set({ lastUsedAt: null });
  const res = await harness.request(path, {}, socketFrom(`203.0.113.${++visitor % 250}`));
  const [feed] = await db().select().from(calendarFeeds);
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: await res.text(),
    lastUsedAt: feed?.lastUsedAt?.getTime() ?? null,
  };
}

async function devAndNew(path: string): Promise<{ dev: FeedAnswer; next: FeedAnswer }> {
  const url = path.startsWith('/api/') ? path : `/api/v1${path}`;
  return { dev: await answerFrom(DEV_FEED, url), next: await answerFrom(NEW_FEED, url) };
}

const SHARED_LINK_FEEDS: Record<string, boolean>[] = [
  { vehicleNames: true, reminders: true, insurance: false },
  { vehicleNames: true, reminders: false, insurance: true },
  { vehicleNames: true, reminders: true, insurance: true },
];

async function expectDevWithCarsInIdOrder(stage: string, path: string): Promise<string[]> {
  const { dev, next } = await devAndNew(path);
  expect(`${stage} ${dev.status}`).toBe(`${stage} 200`);
  expect({ stage, ...next }).toEqual({ stage, ...dev, body: withCarsInIdOrder(dev.body) });
  if (stage === 'before stats' && !ON_POSTGRES) expect(withCarsInIdOrder(dev.body)).toBe(dev.body);
  return summariesOf(next.body);
}

async function sharedCarSummariesThroughPlanChanges(): Promise<string[]> {
  const summaries: string[] = [];
  const path = await createFeed({ vehicleNames: true });
  summaries.push(...(await expectDevWithCarsInIdOrder('before stats', path)));
  await ctx.sql.run('ANALYZE');
  summaries.push(...(await expectDevWithCarsInIdOrder('after stats', path)));
  await crowdLinkTables(1_500);
  await ctx.sql.run('ANALYZE');
  for (let round = 0; round < 8; round++) {
    for (const options of SHARED_LINK_FEEDS) {
      const stage = `warmed ${round} ${JSON.stringify(options)}`;
      const seen = await expectDevWithCarsInIdOrder(stage, await createFeed(options));
      if (options.reminders && options.insurance)
        expect(`${stage} ${seen.length > 0}`).toBe(`${stage} true`);
      summaries.push(...seen);
    }
  }
  return [...new Set(summaries)];
}

describe('with the clock frozen', () => {
  const hostZone = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = 'UTC';
    setSystemTime(FROZEN_NOW);
  });
  afterEach(() => {
    setSystemTime();
    if (hostZone === undefined) delete process.env.TZ;
    else process.env.TZ = hostZone;
  });

  test('the seeded plain and rich feeds are dev’s bodies byte for byte; tied renewals keep id order', async () => {
    await seedFixedGarage();
    const created = await creationTimesById();
    expect([created.get('term-geico'), created.get('term-state-farm')]).toEqual([
      FROZEN_NOW.getTime(),
      FROZEN_NOW.getTime(),
    ]);

    const variants: (Record<string, boolean | string> | undefined)[] = [
      undefined,
      { timeZone: 'UTC', vehicleNames: true, amounts: true },
      { timeZone: 'America/New_York', locale: 'de-DE', vehicleNames: true, amounts: true },
    ];
    for (const options of variants) {
      const { dev, next } = await devAndNew(await createFeed(options));
      const label = JSON.stringify(options ?? 'plain');
      expect(`${label} ${dev.status}`).toBe(`${label} 200`);
      expect(eventBlocks(dev.body).length).toBeGreaterThan(10);
      expect(dev.body).toContain(`DTSTAMP:20250301T090000Z`);
      expect(dayUids(dev.body, '20250502')).toEqual([
        'insurance-term-geico-20250502@vroom',
        'insurance-term-state-farm-20250502@vroom',
      ]);
      expect(withSameDayTiesByCreation(dev.body, created)).toBe(dev.body);
      expect(next).toEqual(dev);
    }
  });

  test('a same-day feed is dev’s body with that day re-sorted by (created_at, id)', async () => {
    await seedSameDayRecords();
    const { dev, next } = await devAndNew(await createFeed());
    const reordered = withSameDayTiesByCreation(dev.body, await creationTimesById());

    expect(next.body).not.toBe(dev.body);
    expect(eventBlocks(next.body).map(startOf)).toEqual(eventBlocks(dev.body).map(startOf));
    expect([...eventBlocks(next.body)].sort()).toEqual([...eventBlocks(dev.body)].sort());
    expect(next).toEqual({ ...dev, body: reordered });
  });

  test('events on one day are ordered by when their record was created, then by its id', async () => {
    await seedSameDayRecords();
    const ics = await (await fetchFeed(await createFeed())).text();

    expect(dayUids(ics, '20250310')).toEqual([
      'reminder-zz-made-first-20250310@vroom',
      'loan-loan-made-second-20250310@vroom',
      'insurance-term-made-third-20250310@vroom',
      'reminder-aa-made-last-20250310@vroom',
      'reminder-bb-made-last-20250310@vroom',
      'insurance-zz-made-last-20250310@vroom',
    ]);
  });

  test('a one-renewal policy covering two cars names them in car id order, as dev does with its link index', async () => {
    await seedVanAndCar();
    await seedSharedRenewals(1);

    expect(await sharedCarSummariesThroughPlanChanges()).toEqual([
      `Insurance renews: Acme · ${CARS_IN_ID_ORDER}`,
    ]);
  });

  test('twenty renewals of a two-car policy name the cars in car id order through planner and plan-cache changes', async () => {
    await seedVanAndCar();
    await seedSharedRenewals(20);

    expect(await sharedCarSummariesThroughPlanChanges()).toEqual([
      `Insurance renews: Acme · ${CARS_IN_ID_ORDER}`,
    ]);
  });

  test('a reminder shared by two cars names them in car id order, as dev does with its link index', async () => {
    await seedVanAndCar();
    await seedSharedReminders(1);

    expect(await sharedCarSummariesThroughPlanChanges()).toEqual([
      `Reminder: Shared 000 · ${CARS_IN_ID_ORDER}`,
    ]);
  });

  test('twenty reminders shared by two cars name the cars in car id order through planner and plan-cache changes', async () => {
    await seedVanAndCar();
    await seedSharedReminders(20);

    expect(await sharedCarSummariesThroughPlanChanges()).toEqual(
      Array.from({ length: 20 }, (_, i) => `Reminder: Shared ${nth(i)} · ${CARS_IN_ID_ORDER}`)
    );
  });

  test('reminders spend the shared schedule cap in the database’s id order, as on dev', async () => {
    await seedDailyRemindersPastTheStepCap();
    const { dev, next } = await devAndNew(await createFeed());
    const reordered = withSameDayTiesByCreation(dev.body, await creationTimesById());
    const lastDays = (ics: string, id: string) =>
      eventBlocks(ics).filter((block) => uidOf(block).startsWith(`reminder-${id}-`)).length;

    expect(lastDays(dev.body, '\uFF21-daily')).not.toBe(lastDays(dev.body, '\u{1F697}-daily'));
    expect(next).toEqual({ ...dev, body: reordered });
  });

  test('made-up, malformed, revoked and disabled-owner links answer exactly as on dev', async () => {
    await seedFixedGarage();
    const replaced = await createFeed();
    const current = await createFeed();
    const misses = [
      `/api/v1/calendar/feed/${'A'.repeat(43)}.ics`,
      '/api/v1/calendar/feed/short.ics',
      `/api/v1/calendar/feed/${'A'.repeat(43)}.txt`,
      '/api/v1/calendar/feed/..%2F.ics',
      `${current.replace(/\.ics$/, '')}%2E.ics`,
      replaced,
    ];
    const expectSameAsDev = async (path: string, status: number) => {
      const { dev, next } = await devAndNew(path);
      expect(`${path} ${dev.status}`).toBe(`${path} ${status}`);
      expect(next).toEqual(dev);
    };
    for (const path of misses) await expectSameAsDev(path, 404);
    await expectSameAsDev(current, 200);

    await db().update(users).set({ disabledAt: FROZEN_NOW }).where(eq(users.id, ctx.user.id));
    await expectSameAsDev(current, 404);

    await db().update(users).set({ disabledAt: null }).where(eq(users.id, ctx.user.id));
    await ctx.authed('DELETE', '/api/v1/calendar/feed');
    await expectSameAsDev(current, 404);
  });
});

test('a revoked link answers exactly like a made-up one', async () => {
  const replaced = await createFeed();
  const current = await createFeed();
  const answer = async (path: string) => {
    const res = await fetchFeed(path);
    return {
      status: res.status,
      type: res.headers.get('content-type'),
      cache: res.headers.get('cache-control'),
      body: await res.text(),
    };
  };
  const madeUp = await answer(`/api/v1/calendar/feed/${'A'.repeat(43)}.ics`);
  expect(madeUp).toEqual({
    status: 404,
    type: 'application/json',
    cache: 'private, no-store',
    body: '{"success":false,"error":{"code":"NotFoundError","message":"Calendar feed not found"}}',
  });
  expect(await answer(replaced)).toEqual(madeUp);
  await ctx.authed('DELETE', '/api/v1/calendar/feed');
  expect(await answer(current)).toEqual(madeUp);
});
