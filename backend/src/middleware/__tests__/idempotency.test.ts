import { describe, expect, setSystemTime, test } from 'bun:test';
import { type Context, Hono } from 'hono';
import type { AuthUser } from '../../api/auth/session-types';
import { errorHandler } from '../error-handler';
import { idempotency, prefersRespondAsync } from '../idempotency';

interface CountBody {
  count: number;
}
interface ErrorBody {
  success: boolean;
  error: { code: string; message: string };
}

function makeApp(
  opts: {
    required?: boolean;
    userId?: string;
    failStatus?: number;
    nonJsonBody?: boolean;
    status?: number;
  } = {}
) {
  const app = new Hono();
  app.onError(errorHandler);
  let count = 0;

  if (opts.userId) {
    const uid = opts.userId;
    app.use('*', async (c, next) => {
      c.set('user', { id: uid } as unknown as AuthUser);
      return next();
    });
  }
  app.use('*', idempotency({ required: opts.required }));

  const handle = (c: Context) => {
    count += 1;
    if (opts.failStatus) {
      return c.json(
        { success: false, error: { code: 'BOOM', message: 'fail' } },
        opts.failStatus as never
      );
    }
    if (opts.nonJsonBody) {
      return c.body('id,amount\nx,1', 200, { 'content-type': 'text/csv' });
    }
    return c.json({ count }, (opts.status ?? 200) as never);
  };
  app.post('/op', handle);
  app.get('/op', handle);

  return { app, getCount: () => count };
}

const JSON_HEADERS = { 'content-type': 'application/json' };

describe('idempotency middleware — method & key gating', () => {
  test('GET (non-mutating) bypasses idempotency entirely — never cached', async () => {
    const { app, getCount } = makeApp();
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-get' };
    await app.request('/op', { method: 'GET', headers });
    await app.request('/op', { method: 'GET', headers });
    expect(getCount()).toBe(2);
  });

  test('a missing key with required:false passes through (no caching possible without a key)', async () => {
    const { app, getCount } = makeApp();
    await app.request('/op', { method: 'POST', headers: JSON_HEADERS });
    await app.request('/op', { method: 'POST', headers: JSON_HEADERS });
    expect(getCount()).toBe(2);
  });

  test('a missing key with required:true throws a 400 ValidationError', async () => {
    const { app, getCount } = makeApp({ required: true });
    const res = await app.request('/op', { method: 'POST', headers: JSON_HEADERS });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('ValidationError');
    expect(getCount()).toBe(0);
  });
});

describe('idempotency middleware — caching contract', () => {
  test('a duplicate POST replays the cached response without re-running the handler', async () => {
    const { app, getCount } = makeApp();
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-replay' };

    const first = await app.request('/op', { method: 'POST', headers });
    expect(first.status).toBe(200);
    expect(((await first.json()) as CountBody).count).toBe(1);
    expect(getCount()).toBe(1);

    const second = await app.request('/op', { method: 'POST', headers });
    expect(second.status).toBe(200);
    expect(((await second.json()) as CountBody).count).toBe(1);
    expect(getCount()).toBe(1);
  });

  test('the store key is user-scoped — two users sharing one key do not collide', async () => {
    const sharedKey = { ...JSON_HEADERS, 'Idempotency-Key': 'k-shared' };
    const userA = makeApp({ userId: 'user-a' });
    const userB = makeApp({ userId: 'user-b' });

    await userA.app.request('/op', { method: 'POST', headers: sharedKey });
    await userB.app.request('/op', { method: 'POST', headers: sharedKey });

    expect(userA.getCount()).toBe(1);
    expect(userB.getCount()).toBe(1);
  });

  test('a non-2xx response is NOT cached — a transient failure is not replayed forever', async () => {
    const { app, getCount } = makeApp({ failStatus: 500 });
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-fail' };

    const first = await app.request('/op', { method: 'POST', headers });
    expect(first.status).toBe(500);
    expect(getCount()).toBe(1);

    const second = await app.request('/op', { method: 'POST', headers });
    expect(second.status).toBe(500);
    expect(getCount()).toBe(2);
  });

  test('a non-JSON 2xx body does NOT 500 and is NOT cached — the dup safely re-runs', async () => {
    const { app, getCount } = makeApp({ nonJsonBody: true });
    const headers = { 'Idempotency-Key': 'k-nonjson' };

    const first = await app.request('/op', { method: 'POST', headers });
    expect(first.status, 'a non-JSON 2xx must NOT be turned into a 500').toBe(200);
    expect(await first.text()).toContain('id,amount');
    expect(getCount()).toBe(1);

    const second = await app.request('/op', { method: 'POST', headers });
    expect(second.status).toBe(200);
    expect(getCount()).toBe(2);
  });

  test('an entry older than the TTL is dropped — the handler runs again', async () => {
    const { app, getCount } = makeApp();
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-ttl' };
    try {
      setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      await app.request('/op', { method: 'POST', headers });
      expect(getCount()).toBe(1);

      setSystemTime(new Date('2024-01-02T01:00:00.000Z'));
      await app.request('/op', { method: 'POST', headers });
      expect(getCount()).toBe(2);
    } finally {
      setSystemTime();
    }
  });
});

describe('idempotency middleware — key reuse and key length', () => {
  test('reusing a key with a different body is a 422 and the handler does not run again', async () => {
    const { app, getCount } = makeApp({ userId: 'u-reuse' });
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-reuse-body' };
    await app.request('/op', { method: 'POST', headers, body: JSON.stringify({ a: 1 }) });

    const res = await app.request('/op', {
      method: 'POST',
      headers,
      body: JSON.stringify({ a: 2 }),
    });

    expect(res.status).toBe(422);
    expect(((await res.json()) as ErrorBody).error.code).toBe('UnprocessableEntityError');
    expect(getCount()).toBe(1);
  });

  test('the same body replays the first response', async () => {
    const { app, getCount } = makeApp({ userId: 'u-replay' });
    const headers = { ...JSON_HEADERS, 'Idempotency-Key': 'k-same-body' };
    const body = JSON.stringify({ a: 1 });
    await app.request('/op', { method: 'POST', headers, body });

    const res = await app.request('/op', { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(((await res.json()) as CountBody).count).toBe(1);
    expect(getCount()).toBe(1);
  });

  test('a retried multipart upload replays even though its boundary changed', async () => {
    const { app, getCount } = makeApp({ userId: 'u-multipart' });
    const send = () => {
      const form = new FormData();
      form.append('mode', 'preview');
      form.append('file', new File([new Uint8Array([1, 2, 3])], 'backup.zip'));
      return app.request('/op', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'k-multipart' },
        body: form,
      });
    };
    await send();

    const res = await send();

    expect(res.status).toBe(200);
    expect(getCount()).toBe(1);
  });

  test('a key longer than 255 characters is a 400', async () => {
    const { app, getCount } = makeApp();
    const res = await app.request('/op', {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'Idempotency-Key': 'k'.repeat(256) },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe('ValidationError');
    expect(getCount()).toBe(0);
  });
});

describe('idempotency middleware — repeats of a request that asked to respond async', () => {
  const ask = (app: Hono, key: string, prefer?: string) =>
    app.request('/op', {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'Idempotency-Key': key, ...(prefer && { prefer }) },
    });

  test('a key answered 202 to respond-async is refused when repeated without it', async () => {
    const { app, getCount } = makeApp({ status: 202 });
    expect((await ask(app, 'k-job', 'respond-async')).status).toBe(202);

    expect((await ask(app, 'k-job')).status).toBe(422);
    expect(getCount()).toBe(1);
  });

  test('a route that answered 200 despite respond-async replays to a plain repeat', async () => {
    const { app, getCount } = makeApp();
    expect((await ask(app, 'k-direct', 'respond-async')).status).toBe(200);

    const again = await ask(app, 'k-direct');
    expect(again.status).toBe(200);
    expect(((await again.json()) as CountBody).count).toBe(1);
    expect(getCount()).toBe(1);
  });
});

describe('prefersRespondAsync', () => {
  const app = new Hono();
  app.get('/prefer', (c) => c.json({ async: prefersRespondAsync(c) }));
  const reads = async (prefer: string) => {
    const res = await app.request('/prefer', { headers: { prefer } });
    return ((await res.json()) as { async: boolean }).async;
  };

  test.each([
    'respond-async',
    'Respond-Async',
    'respond-async, wait=10',
    'wait=10, RESPOND-ASYNC',
    'respond-async; foo=bar',
  ])('reads "%s" as asking for a job', async (prefer) => {
    expect(await reads(prefer)).toBe(true);
  });

  test.each(['', 'x-respond-async', '"respond-async"', 'respond_async', 'return=respond-async'])(
    'does not read "%s" as asking for a job',
    async (prefer) => {
      expect(await reads(prefer)).toBe(false);
    }
  );
});
