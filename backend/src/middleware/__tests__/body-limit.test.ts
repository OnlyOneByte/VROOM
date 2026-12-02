import { describe, expect, test } from 'bun:test';
import { type Context, Hono } from 'hono';
import { bodyLimit } from '../body-limit';

interface BodyLimitErrorBody {
  success: boolean;
  error: { code: string; message: string };
}

function makeApp(opts: { maxSize: number; message?: string }) {
  let handlerRuns = 0;
  const app = new Hono();
  app.use('*', bodyLimit({ maxSize: opts.maxSize, message: opts.message }));
  app.post('/upload', (c: Context) => {
    handlerRuns++;
    return c.json({ ok: true });
  });
  return { app, runs: () => handlerRuns };
}

function uploadWithLength(app: Hono, contentLength: string) {
  return app.request('/upload', {
    method: 'POST',
    headers: { 'content-length': contentLength },
  });
}

describe('body-limit middleware — size enforcement', () => {
  test('a request UNDER the max passes through to the handler (200)', async () => {
    const { app, runs } = makeApp({ maxSize: 1000 });
    const res = await uploadWithLength(app, '500');
    expect(res.status).toBe(200);
    expect(runs()).toBe(1);
  });

  test('a request OVER the max is rejected with 413 PAYLOAD_TOO_LARGE and the handler never runs', async () => {
    const { app, runs } = makeApp({ maxSize: 1000 });
    const res = await uploadWithLength(app, '2000');
    expect(res.status).toBe(413);
    const body = (await res.json()) as BodyLimitErrorBody;
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(body.error.message).toContain('maximum size of');
    expect(body.error.message).toContain('MB');
    expect(runs()).toBe(0);
  });

  test('a request EXACTLY at the max passes (the check is strict `size > maxSize`)', async () => {
    const { app, runs } = makeApp({ maxSize: 1000 });
    const res = await uploadWithLength(app, '1000');
    expect(res.status).toBe(200);
    expect(runs()).toBe(1);
  });

  test('a request with no Content-Length and no body passes through', async () => {
    const { app, runs } = makeApp({ maxSize: 10 });
    const res = await app.request('/upload', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(runs()).toBe(1);
  });

  function streamedApp(maxSize: number) {
    const app = new Hono();
    app.use('*', bodyLimit({ maxSize }));
    app.post('/upload', async (c: Context) => {
      const text = await c.req.text().catch(() => {
        throw new Error('handler could not read the body');
      });
      return c.json({ length: text.length });
    });
    return app;
  }

  function streamed(app: Hono, bytes: number) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(bytes)));
        controller.close();
      },
    });
    return app.request('/upload', { method: 'POST', body, duplex: 'half' } as RequestInit);
  }

  test('a streamed body with no Content-Length is counted and refused past the max', async () => {
    const res = await streamed(streamedApp(1000), 2000);
    expect(res.status).toBe(413);
    const body = (await res.json()) as BodyLimitErrorBody;
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  test('a streamed body under the max reaches the handler whole', async () => {
    const res = await streamed(streamedApp(1000), 600);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { length: number }).length).toBe(600);
  });

  test('a malformed (non-numeric) Content-Length passes through (NaN > maxSize is false)', async () => {
    const { app, runs } = makeApp({ maxSize: 10 });
    const res = await uploadWithLength(app, 'not-a-number');
    expect(res.status).toBe(200);
    expect(runs()).toBe(1);
  });

  test('a custom message overrides the default 413 copy', async () => {
    const custom = 'Upload too big — trim it down.';
    const { app } = makeApp({ maxSize: 1000, message: custom });
    const res = await uploadWithLength(app, '5000');
    expect(res.status).toBe(413);
    const body = (await res.json()) as BodyLimitErrorBody;
    expect(body.error.message).toBe(custom);
  });

  test('the MB-formatted default message reflects a multi-MB max and received size', async () => {
    const { app } = makeApp({ maxSize: 5 * 1024 * 1024 });
    const res = await uploadWithLength(app, `${10 * 1024 * 1024}`);
    expect(res.status).toBe(413);
    const body = (await res.json()) as BodyLimitErrorBody;
    expect(body.error.message).toContain('5.00MB');
    expect(body.error.message).toContain('10.00MB');
  });
});
