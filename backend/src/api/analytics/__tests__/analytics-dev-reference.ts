import type { RequestFn } from '../../../test-helpers/http-client';
import { referenceApp } from './reference/app';

const devApp = referenceApp();

export function onDev(cookie: string): RequestFn {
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

export async function answerOf(
  request: RequestFn,
  path: string
): Promise<{ status: number; body: unknown }> {
  const res = await request('GET', path);
  return { status: res.status, body: await res.json() };
}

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
