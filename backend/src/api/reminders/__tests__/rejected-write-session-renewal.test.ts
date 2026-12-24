import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { devApp, type Server } from './reference/dev-app';

const NOW = new Date('2025-06-20T12:00:00.000Z');
const CAR = 'renewal-car';
const REMINDER = 'renewal-reminder';
const STALE_VERSION = '2020-01-01T00:00:00.000Z';
const DAY_SECONDS = 86_400;
const nowSeconds = () => Math.floor(NOW.getTime() / 1000);

let ctx: TestApp | undefined;

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

const REJECTED_WRITES = [
  {
    method: 'PUT',
    path: `/api/v1/reminders/${REMINDER}`,
    body: { name: 'Stale', expectedUpdatedAt: STALE_VERSION },
  },
  { method: 'DELETE', path: `/api/v1/reminders/${REMINDER}?expectedUpdatedAt=${STALE_VERSION}` },
] as const;

async function renewalOf(target: 'dev' | 'pr', write: (typeof REJECTED_WRITES)[number]) {
  setSystemTime(NOW);
  ctx = await createTestApp({ id: 'renewal-owner' });
  const app = ctx;
  await seedCar(app, CAR);
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone, updated_at)
     VALUES (?, ?, 'Service', 'notification', 'monthly', 1736942400, 1752580800, 'UTC', ?)`,
    [REMINDER, app.user.id, nowSeconds() - DAY_SECONDS]
  );
  await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    REMINDER,
    CAR,
  ]);
  const { lucia } = appContext();
  await app.sql.run('DELETE FROM sessions WHERE user_id = ?', [app.user.id]);
  const session = await lucia.createSession(app.user.id, {});
  await app.sql.run('UPDATE sessions SET expires_at = ? WHERE user_id = ?', [
    nowSeconds() + DAY_SECONDS,
    app.user.id,
  ]);
  const server: Server = target === 'dev' ? devApp() : app.app;
  const res = await server.request(write.path, {
    method: write.method,
    headers: {
      Cookie: `${lucia.sessionCookieName}=${session.id}`,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    ...('body' in write && { body: JSON.stringify(write.body) }),
  });
  const renewed = res.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${lucia.sessionCookieName}=`));
  const cookieExpiry = renewed?.match(/Expires=([^;]+)/i)?.[1];
  const [row] = await app.sql.all<{ expires_at: number | string }>(
    'SELECT expires_at FROM sessions WHERE user_id = ?',
    [app.user.id]
  );
  return {
    status: res.status,
    cookieExpiresAt: cookieExpiry ? Math.floor(new Date(cookieExpiry).getTime() / 1000) : null,
    storedExpiresAt: Number(row?.expires_at),
  };
}

describe('a rejected reminder write keeps the session renewal it sends, as on dev', () => {
  for (const write of REJECTED_WRITES) {
    test(
      `a ${write.method} at a stale version renews the cookie and the stored expiry together`,
      async () => {
        const dev = await renewalOf('dev', write);
        ctx?.close();
        ctx = undefined;
        const pr = await renewalOf('pr', write);
        expect(pr).toEqual(dev);
        expect(pr.status).toBe(409);
        expect(pr.cookieExpiresAt).not.toBeNull();
        expect(pr.storedExpiresAt).toBe(pr.cookieExpiresAt ?? 0);
        expect(pr.storedExpiresAt).toBeGreaterThan(nowSeconds() + DAY_SECONDS);
      },
      SETUP_TIMEOUT_MS
    );
  }
});
