import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DEFERRED_SESSION_ROUTES } from '../../permissions/route-guard';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { QUEUED_FOR_HEADER } from '../auth';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const vehicle = { make: 'Honda', model: 'Civic', year: 2020 };

function send(
  path: string,
  body: object,
  queuedFor?: string,
  cookie: string | null = ctx.cookie,
  method = 'POST'
) {
  return ctx.app.request(path, {
    method,
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      ...(cookie && { Cookie: cookie }),
      ...(queuedFor !== undefined && { [QUEUED_FOR_HEADER]: queuedFor }),
    },
    body: JSON.stringify(body),
  });
}

function rename(displayName: string, queuedFor?: string) {
  return send('/api/v1/auth/me', { displayName }, queuedFor, ctx.cookie, 'PATCH');
}

async function displayName(): Promise<string> {
  const row = (await ctx.sql.get(
    `SELECT display_name AS name FROM users WHERE id = '${ctx.user.id}'`
  )) as { name: string };
  return row.name;
}

async function count(table: string): Promise<number> {
  const row = (await ctx.sql.get(`SELECT count(*) AS n FROM ${table}`)) as { n: number };
  return Number(row.n);
}

describe('queued changes are only sent for the account that made them', () => {
  test('the routes below cover both ways a session is checked', () => {
    expect(DEFERRED_SESSION_ROUTES.has('POST /api/v1/vehicles')).toBe(true);
    expect(DEFERRED_SESSION_ROUTES.has('PATCH /api/v1/auth/me')).toBe(false);
  });

  test('a change saved for another account is refused with a keep-and-retry code', async () => {
    const before = await count('vehicles');
    const name = await displayName();

    const car = await send('/api/v1/vehicles', vehicle, 'someone-else');
    const edit = await rename('Renamed User', 'someone-else');

    for (const res of [car, edit]) {
      expect(res.status).toBe(412);
      expect(await json<{ error?: { code?: string } }>(res)).toMatchObject({
        error: { code: 'QUEUED_FOR_OTHER_ACCOUNT' },
      });
    }
    expect(await count('vehicles')).toBe(before);
    expect(await displayName()).toBe(name);
  });

  test('a change saved for this account, or not marked at all, goes through', async () => {
    expect((await send('/api/v1/vehicles', vehicle, ctx.user.id)).status).toBe(201);
    expect((await rename('Renamed User', ctx.user.id)).status).toBe(200);
    expect(await displayName()).toBe('Renamed User');

    expect((await send('/api/v1/vehicles', vehicle)).status).toBe(201);
    expect((await rename('Unmarked User')).status).toBe(200);
    expect(await displayName()).toBe('Unmarked User');
  });

  test('without a session the request is still refused as signed out', async () => {
    const res = await send('/api/v1/vehicles', vehicle, ctx.user.id, null);
    expect(res.status).toBe(401);
  });
});
