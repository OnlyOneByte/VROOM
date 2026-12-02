import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { connect } from 'node:net';
import type { Server } from 'bun';
import { Hono } from 'hono';
import { type RestoreResponse, restoreService } from '../api/sync/restore';
import { RESTORE_MAX_BODY_SIZE } from '../api/sync/restore-body-limit';
import { GLOBAL_MAX_BODY_SIZE } from '../app';
import { bodyLimit } from '../middleware/body-limit';
import { serverOptions } from '../server-options';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../test-helpers/http-client';
import { getClientIp } from '../utils/client-ip';
import { withoutIdleTimeout } from '../utils/timeout';

const MB = 1024 * 1024;
const BUN_DEFAULT_BODY_CAP = 128 * MB;
const OVER_BUN_DEFAULT = BUN_DEFAULT_BODY_CAP + 7 * MB;
const TEST_ORIGIN = 'http://localhost:3000';
const BIG_UPLOAD_TIMEOUT_MS = 60_000;
const ANSWER_WAIT_MS = 10_000;
const BOUNDARY = 'vroom-restore-cap';

function zeroChunks(totalBytes: number, before: Uint8Array, after: Uint8Array) {
  let sent = 0;
  let headSent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!headSent) {
        headSent = true;
        controller.enqueue(before);
        return;
      }
      if (sent < totalBytes) {
        const size = Math.min(MB, totalBytes - sent);
        sent += size;
        controller.enqueue(new Uint8Array(size));
        return;
      }
      controller.enqueue(after);
      controller.close();
    },
  });
}

function streamedBackupForm(fileBytes: number) {
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="mode"\r\n\r\npreview\r\n` +
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="backup.zip"\r\n` +
      'Content-Type: application/zip\r\n\r\n'
  );
  const tail = encoder.encode(`\r\n--${BOUNDARY}--\r\n`);
  return {
    body: zeroChunks(fileBytes, head, tail),
    contentLength: String(head.length + fileBytes + tail.length),
  };
}

function firstAnswer(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer within ${ANSWER_WAIT_MS} ms; got: ${received}`));
    }, ANSWER_WAIT_MS);
    socket.on('data', (chunk) => {
      received += chunk.toString();
      if (received.includes('\r\n\r\n') && received.trimEnd().endsWith('}')) {
        clearTimeout(timer);
        socket.destroy();
        resolve(received);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.write(request);
  });
}

describe('a counted body keeps the request Bun knows the client of', () => {
  let server: Server<unknown>;

  beforeEach(() => {
    const probe = new Hono();
    probe.use('*', bodyLimit({ maxSize: GLOBAL_MAX_BODY_SIZE }));
    probe.post('/ip', async (c) => {
      const ip = getClientIp(c, []);
      await withoutIdleTimeout(c, async () => undefined);
      return c.json({ ip, bytes: (await c.req.arrayBuffer()).byteLength });
    });
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: probe.fetch });
  });

  afterEach(async () => {
    await server.stop(true);
  });

  test('a chunked upload still resolves the client address and idle timeout', async () => {
    const encoder = new TextEncoder();
    const res = await fetch(`http://127.0.0.1:${server.port}/ip`, {
      method: 'POST',
      body: zeroChunks(3 * MB, encoder.encode('['), encoder.encode(']')),
      duplex: 'half',
    } as RequestInit);
    const body = (await res.json()) as { ip: string; bytes: number };
    expect(res.status).toBe(200);
    expect(body.ip).toBe('127.0.0.1');
    expect(body.bytes).toBe(3 * MB + 2);
  });
});

describe('request body caps', () => {
  let ctx: TestApp;
  let server: Server<unknown>;

  beforeEach(async () => {
    ctx = await createTestApp();
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      maxRequestBodySize: serverOptions.maxRequestBodySize,
      fetch: ctx.app.fetch,
    });
  }, SETUP_TIMEOUT_MS);

  afterEach(async () => {
    await server.stop(true);
    ctx.close();
  });

  const url = (path: string) => `http://127.0.0.1:${server.port}/api/v1${path}`;

  test('the server cap covers the restore budget and is above Bun’s 128 MiB default', () => {
    expect(serverOptions.maxRequestBodySize).toBeGreaterThanOrEqual(RESTORE_MAX_BODY_SIZE);
    expect(RESTORE_MAX_BODY_SIZE).toBeGreaterThan(BUN_DEFAULT_BODY_CAP);
  });

  test(
    'a restore upload over 128 MiB reaches the restore',
    async () => {
      const restore = spyOn(restoreService, 'restoreFromBackup').mockResolvedValue({
        success: true,
      } as unknown as RestoreResponse);
      const form = streamedBackupForm(OVER_BUN_DEFAULT);
      try {
        const res = await fetch(url('/sync/restore/from-backup'), {
          method: 'POST',
          headers: {
            cookie: ctx.cookie,
            origin: TEST_ORIGIN,
            'idempotency-key': 'big-restore',
            'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
            'content-length': form.contentLength,
          },
          body: form.body,
          duplex: 'half',
        } as RequestInit);
        expect(res.status, await res.clone().text()).toBe(200);
        expect(restore).toHaveBeenCalledTimes(1);
        const [, uploaded] = restore.mock.calls[0] ?? [];
        expect((uploaded as Buffer | undefined)?.length).toBe(OVER_BUN_DEFAULT);
      } finally {
        restore.mockRestore();
      }
    },
    BIG_UPLOAD_TIMEOUT_MS
  );

  test('a restore over this server’s budget is refused with a message that says why', async () => {
    const declared = RESTORE_MAX_BODY_SIZE + MB;
    const answer = await firstAnswer(
      server.port as number,
      'POST /api/v1/sync/restore/from-backup HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
        `Content-Type: multipart/form-data; boundary=${BOUNDARY}\r\n` +
        `Content-Length: ${declared}\r\nConnection: close\r\n\r\n`
    );
    expect(answer.startsWith('HTTP/1.1 413')).toBe(true);
    const body = JSON.parse(answer.slice(answer.indexOf('\r\n\r\n') + 4));
    expect(body.error.code).toBe('BACKUP_TOO_LARGE');
    expect(body.error.message).toContain('BACKUP_MAX_PHOTO_MB');
    expect(body.error.message).toContain(`${Math.ceil(declared / MB)} MB backup`);
  });

  test(
    'a streamed body past the 10 MB cap is still refused on other routes',
    async () => {
      const encoder = new TextEncoder();
      const res = await fetch(url('/vehicles'), {
        method: 'POST',
        headers: { cookie: ctx.cookie, origin: TEST_ORIGIN, 'content-type': 'application/json' },
        body: zeroChunks(
          GLOBAL_MAX_BODY_SIZE + MB,
          encoder.encode('{"make":"'),
          encoder.encode('"}')
        ),
        duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('PAYLOAD_TOO_LARGE');
    },
    BIG_UPLOAD_TIMEOUT_MS
  );
});
