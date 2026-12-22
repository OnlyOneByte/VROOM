import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { and, eq, inArray } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import {
  calendarFeeds,
  insuranceClaims,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  reminderVehicles,
  users,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { seedGarage } from '../../../db/seed';
import { assignServerRole } from '../../../permissions/grants';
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

const db = () => appContext().asyncDb;

const BASELINE_ENGINE = ON_POSTGRES ? 'postgres' : 'sqlite';
const CAPTURING_BASELINE = process.env.CAPTURE_FEED_BASELINE === '1';
const baselineFile = (name: string) => `${import.meta.dir}/fixtures/seeded-feed.${name}`;
const TIED_RENEWALS = [
  'insurance-term-geico-20250502@vroom',
  'insurance-term-state-farm-20250502@vroom',
];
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

const eventBlocks = (ics: string) => ics.match(/BEGIN:VEVENT\r\n[\s\S]*?END:VEVENT\r\n/g) ?? [];

const uidOf = (block: string) => /UID:(.+)\r\n/.exec(block)?.[1] ?? '';

function withTiesOrderedById(ics: string, tied: string[]): string {
  const blocks = eventBlocks(ics);
  const slots = blocks.flatMap((block, i) => (tied.includes(uidOf(block)) ? [i] : []));
  const byId = slots.map((i) => blocks[i]).sort((a, b) => uidOf(a).localeCompare(uidOf(b)));
  const reordered = blocks.map((block, i) => (slots.includes(i) ? byId[slots.indexOf(i)] : block));
  const tail = ics.slice(ics.lastIndexOf('END:VEVENT\r\n') + 'END:VEVENT\r\n'.length);
  return `${ics.slice(0, ics.indexOf('BEGIN:VEVENT'))}${reordered.join('')}${tail}`;
}

async function matchesCapturedBaseline(variant: 'plain' | 'rich', body: string): Promise<void> {
  const file = baselineFile(`${BASELINE_ENGINE}.${variant}.ics`);
  if (CAPTURING_BASELINE) {
    await Bun.write(file, body);
    return;
  }
  const baseline = await Bun.file(file).text();
  const expected = withTiesOrderedById(baseline, TIED_RENEWALS);
  expect(eventBlocks(expected).sort()).toEqual(eventBlocks(baseline).sort());
  expect(dayUids(expected, '20250502')).toEqual(TIED_RENEWALS);
  expect(body).toBe(expected);
}

async function recordBaselineSource(): Promise<void> {
  if (!CAPTURING_BASELINE) return;
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', ...args])
      .stdout.toString()
      .trim();
  const source = {
    commit: git('rev-parse', 'HEAD'),
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    engine: BASELINE_ENGINE,
    now: FROZEN_NOW.toISOString(),
    timeZone: process.env.TZ,
  };
  await Bun.write(
    baselineFile(`${BASELINE_ENGINE}.source.json`),
    `${JSON.stringify(source, null, 2)}\n`
  );
}

const dayUids = (ics: string, day: string) =>
  [...ics.matchAll(/UID:(.+)\r\n/g)].map((m) => m[1]).filter((uid) => uid.includes(`-${day}@`));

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

  test('the seeded feed is the captured baseline byte for byte, same-day renewals ordered by id', async () => {
    await seedFixedGarage();
    const created = await db()
      .select({ createdAt: insuranceTerms.createdAt })
      .from(insuranceTerms)
      .where(inArray(insuranceTerms.id, ['term-geico', 'term-state-farm']));
    expect(created.map((t) => t.createdAt?.getTime())).toEqual([
      FROZEN_NOW.getTime(),
      FROZEN_NOW.getTime(),
    ]);

    const plain = await (await fetchFeed(await createFeed({ timeZone: 'UTC' }))).text();
    await matchesCapturedBaseline('plain', plain);

    const rich = await (
      await fetchFeed(await createFeed({ timeZone: 'UTC', vehicleNames: true, amounts: true }))
    ).text();
    await matchesCapturedBaseline('rich', rich);
    await recordBaselineSource();
  });

  test('events on one day are ordered by when their record was created, then by its id', async () => {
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
