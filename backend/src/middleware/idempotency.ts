import { createHash } from 'node:crypto';
import type { Context, Next } from 'hono';
import { UnprocessableEntityError, ValidationError } from '../errors';
import { type IdempotencyRecord, limitStore } from './limit-store';

const MAX_KEY_LENGTH = 255;
export const IDEMPOTENCY_KEPT_MS = 24 * 60 * 60 * 1000;

export function prefersRespondAsync(c: Context): boolean {
  return (c.req.header('prefer') ?? '')
    .split(',')
    .some((preference) => preference.split(/[=;]/)[0]?.trim().toLowerCase() === 'respond-async');
}

async function requestFingerprint(c: Context): Promise<string> {
  const hash = createHash('sha256').update(`${c.req.method} ${c.req.path}\n`);
  const body = await c.req.arrayBuffer();
  const form = await multipartFields(body, c.req.header('content-type') ?? '');
  if (!form) return hash.update(new Uint8Array(body)).digest('hex');
  for (const [name, value] of form) {
    const bytes =
      typeof value === 'string'
        ? new TextEncoder().encode(value)
        : new Uint8Array(await value.arrayBuffer());
    hash.update(`${name}\0${bytes.byteLength}\0`).update(bytes);
  }
  return hash.digest('hex');
}

async function multipartFields(
  body: ArrayBuffer,
  contentType: string
): Promise<[string, string | Blob][] | null> {
  if (!contentType.startsWith('multipart/form-data')) return null;
  const form = await new Response(body, { headers: { 'content-type': contentType } })
    .formData()
    .catch(() => null);
  if (!form) return null;
  const fields: [string, string | Blob][] = [];
  form.forEach((value, name) => {
    fields.push([name, value]);
  });
  return fields;
}

function readIdempotencyKey(c: Context, required: boolean): string | null {
  const key = c.req.header('Idempotency-Key');
  if (!key) {
    if (required) throw new ValidationError('Idempotency-Key header required');
    return null;
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw new ValidationError(`Idempotency-Key must be at most ${MAX_KEY_LENGTH} characters`);
  }
  return key;
}

async function cachedReplay(
  storeKey: string,
  fingerprint: string,
  wantsAsync: boolean
): Promise<IdempotencyRecord | undefined> {
  const cached = await limitStore().getIdempotency(storeKey, Date.now());
  if (cached && cached.fingerprint !== fingerprint) {
    throw new UnprocessableEntityError(
      'This Idempotency-Key was already used for a different request'
    );
  }
  if (cached?.respondedAsync && !wantsAsync) {
    throw new UnprocessableEntityError(
      'This Idempotency-Key started a background job; repeat it with Prefer: respond-async'
    );
  }
  return cached;
}

export function idempotency(options: { required?: boolean } = {}) {
  return async (c: Context, next: Next) => {
    if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(c.req.method)) {
      return next();
    }

    const idempotencyKey = readIdempotencyKey(c, options.required ?? false);
    if (!idempotencyKey) return next();

    const userId = c.get('user')?.id || 'anonymous';
    const storeKey = `${userId}:${idempotencyKey}`;
    const fingerprint = await requestFingerprint(c);

    const wantsAsync = prefersRespondAsync(c);
    const cached = await cachedReplay(storeKey, fingerprint, wantsAsync);
    if (cached) {
      return c.json(cached.response, cached.status as never);
    }

    await next();

    const status = c.res.status;
    if (status < 200 || status >= 300) return;

    let responseBody: unknown;
    try {
      responseBody = await c.res.clone().json();
    } catch {
      // Not JSON: leave the response uncached.
      return;
    }
    await limitStore().setIdempotency(
      storeKey,
      {
        fingerprint,
        response: responseBody,
        status,
        timestamp: Date.now(),
        respondedAsync: status === 202 && wantsAsync,
      },
      IDEMPOTENCY_KEPT_MS
    );
  };
}
