import type { Hono } from 'hono';
import { activityChecksSettled } from '../../../middleware/activity';
import type { RequestFn } from '../../../test-helpers/http-client';
import { referenceApp } from './reference/app';

const devApps = new WeakMap<Hono, Hono>();

export function devAppBeside(live: Hono): Hono {
  const known = devApps.get(live);
  if (known) return known;
  const built = referenceApp(live);
  devApps.set(live, built);
  return built;
}

export function onDev(live: Hono, cookie: string): RequestFn {
  const devApp = devAppBeside(live);
  return async (method, path, body) => {
    const res = await devApp.request(path, {
      method,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookie,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    await activityChecksSettled();
    return res;
  };
}

export interface Answer {
  status: number;
  headers: [string, string][];
  body: string;
}

export async function answerOf(request: RequestFn, path: string): Promise<Answer> {
  const res = await request('GET', path);
  return { status: res.status, headers: [...res.headers], body: await res.text() };
}

export const dataOf = <T>(answer: Answer): T => (JSON.parse(answer.body) as { data: T }).data;

export async function pinnedZone<T>(zone: string, run: () => Promise<T>): Promise<T> {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await run();
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, 'TZ');
    else process.env.TZ = before;
  }
}
