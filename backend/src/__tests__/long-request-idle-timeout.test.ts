import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { connect } from 'node:net';
import type { Server } from 'bun';
import { setPhotosServiceBuilderForTest } from '../api/photos/receipt-drafts-route';
import * as receiptDrafts from '../api/photos/receipt-drafts-service';
import * as llmOrchestrator from '../api/providers/domains/llm/orchestrator';
import * as llmRegistry from '../api/providers/domains/llm/registry';
import * as vlmRegistry from '../api/providers/domains/vlm/registry';
import * as providerResolve from '../api/providers/resolve';
import { backupService } from '../api/sync/backup';
import { backupOrchestrator } from '../api/sync/backup-orchestrator';
import { type RestoreResponse, restoreService } from '../api/sync/restore';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../test-helpers/http-client';
import { SERVER_IDLE_TIMEOUT_SECONDS } from '../utils/timeout';

const TEST_ORIGIN = 'http://localhost:3000';
const TEST_IDLE_SECONDS = 1;
const SLOW_MS = 6000;
const SLOW_TEST_TIMEOUT_MS = 20_000;
const CLOSE_WAIT_MS = 12_000;

function upload() {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(16)], 'backup.zip', { type: 'application/zip' }));
  form.append('mode', 'preview');
  return form;
}

function withinMs<T>(ms: number, promise: Promise<T>): Promise<T | 'timed out'> {
  return Promise.race([promise, Bun.sleep(ms).then(() => 'timed out' as const)]);
}

describe('long requests outlive the idle timeout', () => {
  let ctx: TestApp;
  let server: Server<unknown>;
  let timeoutCalls: number[];

  beforeEach(async () => {
    ctx = await createTestApp();
    timeoutCalls = [];
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: TEST_IDLE_SECONDS,
      fetch: (req, srv) =>
        ctx.app.fetch(req, {
          timeout: (r: Request, seconds: number) => {
            timeoutCalls.push(seconds);
            srv.timeout(r, seconds === SERVER_IDLE_TIMEOUT_SECONDS ? TEST_IDLE_SECONDS : seconds);
          },
        }),
    });
  }, SETUP_TIMEOUT_MS);

  afterEach(async () => {
    await server.stop(true);
    ctx.close();
  });

  const url = (path: string) => `http://127.0.0.1:${server.port}/api/v1${path}`;

  test(
    'a restore that takes longer than the idle timeout still answers',
    async () => {
      const spy = spyOn(restoreService, 'restoreFromBackup').mockImplementation(async () => {
        await Bun.sleep(SLOW_MS);
        return { success: true } as unknown as RestoreResponse;
      });
      try {
        const res = await fetch(url('/sync/restore/from-backup'), {
          method: 'POST',
          headers: { cookie: ctx.cookie, origin: TEST_ORIGIN, 'idempotency-key': 'slow-restore' },
          body: upload(),
        });
        expect(res.status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'a restore sent without a Content-Length lifts the idle timeout on its own connection',
    async () => {
      const bunCreated: boolean[] = [];
      await server.stop(true);
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: TEST_IDLE_SECONDS,
        fetch: (req, srv) =>
          ctx.app.fetch(req, {
            timeout: (r: Request, seconds: number) => {
              bunCreated.push(srv.requestIP(r) !== null);
              timeoutCalls.push(seconds);
              srv.timeout(r, seconds === SERVER_IDLE_TIMEOUT_SECONDS ? TEST_IDLE_SECONDS : seconds);
            },
          }),
      });
      const spy = spyOn(restoreService, 'restoreFromBackup').mockImplementation(async () => {
        await Bun.sleep(SLOW_MS);
        return { success: true } as unknown as RestoreResponse;
      });
      try {
        const form = new TextEncoder().encode(
          '--chunked\r\nContent-Disposition: form-data; name="mode"\r\n\r\npreview\r\n' +
            '--chunked\r\nContent-Disposition: form-data; name="file"; filename="backup.zip"\r\n' +
            'Content-Type: application/zip\r\n\r\nzip-bytes\r\n--chunked--\r\n'
        );
        const chunked = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(form);
            controller.close();
          },
        });
        const res = await fetch(url('/sync/restore/from-backup'), {
          method: 'POST',
          headers: {
            cookie: ctx.cookie,
            origin: TEST_ORIGIN,
            'idempotency-key': 'slow-chunked-restore',
            'content-type': 'multipart/form-data; boundary=chunked',
          },
          body: chunked,
          duplex: 'half',
        } as RequestInit);
        expect(res.status, await res.clone().text()).toBe(200);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
        expect(bunCreated, 'the idle timeout is set on the request Bun owns').toEqual([true, true]);
      } finally {
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'a backup run that takes longer than the idle timeout still answers',
    async () => {
      const spy = spyOn(backupOrchestrator, 'execute').mockImplementation(async () => {
        await Bun.sleep(SLOW_MS);
        return { status: 'completed', outcome: 'success' } as never;
      });
      try {
        const res = await fetch(url('/sync'), {
          method: 'POST',
          headers: { cookie: ctx.cookie, origin: TEST_ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ syncTypes: ['backup'] }),
        });
        expect(res.status).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'a backup download that takes longer than the idle timeout still answers',
    async () => {
      const spy = spyOn(backupService, 'exportAsZip').mockImplementation(async () => {
        await Bun.sleep(SLOW_MS);
        return Buffer.from('zip');
      });
      try {
        const res = await fetch(url('/sync/backups/download'), { headers: { cookie: ctx.cookie } });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('zip');
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'a kept-alive connection gets the idle timeout back once the response is sent',
    async () => {
      const spy = spyOn(backupService, 'exportAsZip').mockResolvedValue(Buffer.from('zip'));
      const socket = connect(server.port as number, '127.0.0.1');
      try {
        let received = '';
        socket.on('data', (chunk) => {
          received += chunk.toString();
        });
        const closed = new Promise<'closed'>((resolve) =>
          socket.on('close', () => resolve('closed'))
        );
        socket.write(
          'GET /api/v1/sync/backups/download HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
            `Cookie: ${ctx.cookie}\r\nConnection: keep-alive\r\n\r\n`
        );
        expect(await withinMs(CLOSE_WAIT_MS, closed)).toBe('closed');
        expect(received.startsWith('HTTP/1.1 200')).toBe(true);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        socket.destroy();
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'an upload that stalls is still closed at the idle timeout',
    async () => {
      const spy = spyOn(restoreService, 'restoreFromBackup');
      const encoder = new TextEncoder();
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('--stall\r\nContent-Disposition: form-data; '));
        },
      });
      try {
        const outcome = await withinMs(
          CLOSE_WAIT_MS,
          fetch(url('/sync/restore/from-backup'), {
            method: 'POST',
            headers: {
              cookie: ctx.cookie,
              origin: TEST_ORIGIN,
              'idempotency-key': 'stalled-restore',
              'content-type': 'multipart/form-data; boundary=stall',
            },
            body: stalled,
          }).then(
            (res) => `status ${res.status}`,
            () => 'closed'
          )
        );
        expect(outcome).not.toBe('timed out');
        expect(spy).not.toHaveBeenCalled();
        expect(timeoutCalls).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  async function seedStorageProvider(id: string, providerType: string) {
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status)
       VALUES (?, ?, 'storage', ?, 'Test', '', ?, 'active')`,
      [id, ctx.user.id, providerType, JSON.stringify({})]
    );
  }

  test(
    'a restore from a storage provider that takes longer than the idle timeout still answers',
    async () => {
      await seedStorageProvider('p-restore', 's3');
      const spies: { mockRestore(): void }[] = [];
      try {
        spies.push(spyOn(backupService, 'downloadBackup').mockResolvedValue(Buffer.from('zip')));
        const restore = spyOn(restoreService, 'restoreFromBackup').mockImplementation(async () => {
          await Bun.sleep(SLOW_MS);
          return { success: true } as unknown as RestoreResponse;
        });
        spies.push(restore);
        const res = await fetch(url('/sync/restore/from-provider'), {
          method: 'POST',
          headers: {
            cookie: ctx.cookie,
            origin: TEST_ORIGIN,
            'content-type': 'application/json',
            'idempotency-key': 'slow-provider-restore',
          },
          body: JSON.stringify({
            sourceType: 'zip',
            providerId: 'p-restore',
            fileRef: 'Backups/vroom-backup-1.zip',
            mode: 'preview',
          }),
        });
        expect(res.status).toBe(200);
        expect(restore).toHaveBeenCalledTimes(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'an import of receipts from Google Photos that takes longer than the idle timeout still answers',
    async () => {
      await seedStorageProvider('p-photos', 'google-photos');
      const spies: { mockRestore(): void }[] = [];
      setPhotosServiceBuilderForTest(() => ({}) as never);
      try {
        spies.push(
          spyOn(providerResolve, 'resolveProvider').mockResolvedValue({
            id: 'vlm-1',
            providerType: 'openai-compatible',
          } as never)
        );
        spies.push(spyOn(vlmRegistry, 'getVlmProvider').mockResolvedValue({} as never));
        const stage = spyOn(receiptDrafts, 'stageReceiptDrafts').mockImplementation(async () => {
          await Bun.sleep(SLOW_MS);
          return [];
        });
        spies.push(stage);
        const res = await fetch(url('/photos/receipt-drafts'), { headers: { cookie: ctx.cookie } });
        expect(res.status).toBe(200);
        expect(stage).toHaveBeenCalledTimes(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        for (const spy of spies) spy.mockRestore();
        setPhotosServiceBuilderForTest(null);
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'an assistant reply that takes longer than the idle timeout still answers',
    async () => {
      const spies: { mockRestore(): void }[] = [];
      try {
        spies.push(
          spyOn(providerResolve, 'resolveProvider').mockResolvedValue({
            id: 'llm-1',
            providerType: 'openai-compatible',
          } as never)
        );
        spies.push(spyOn(llmRegistry, 'getLlmProvider').mockResolvedValue({} as never));
        const assistant = spyOn(llmOrchestrator, 'runAssistant').mockImplementation(async () => {
          await Bun.sleep(SLOW_MS);
          return { reply: 'done', toolsUsed: [] };
        });
        spies.push(assistant);
        const res = await fetch(url('/assistant/chat'), {
          method: 'POST',
          headers: { cookie: ctx.cookie, origin: TEST_ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'hi' }),
        });
        expect(res.status).toBe(200);
        expect(assistant).toHaveBeenCalledTimes(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test(
    'a receipt scan that takes longer than the idle timeout still answers',
    async () => {
      let scans = 0;
      const spies: { mockRestore(): void }[] = [];
      try {
        spies.push(
          spyOn(providerResolve, 'resolveProvider').mockResolvedValue({
            id: 'vlm-1',
            providerType: 'openai-compatible',
          } as never)
        );
        spies.push(
          spyOn(vlmRegistry, 'getVlmProvider').mockResolvedValue({
            extractReceipt: async () => {
              scans++;
              await Bun.sleep(SLOW_MS);
              return '{"amount": 12.5}';
            },
          } as never)
        );
        const form = new FormData();
        form.append('image', new Blob([new Uint8Array(16)], { type: 'image/jpeg' }), 'r.jpg');
        const res = await fetch(url('/receipts/parse'), {
          method: 'POST',
          headers: { cookie: ctx.cookie, origin: TEST_ORIGIN },
          body: form,
        });
        expect(res.status).toBe(200);
        expect(scans).toBe(1);
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );

  test('an unauthenticated request is refused before the idle timeout is lifted', async () => {
    const spy = spyOn(restoreService, 'restoreFromBackup');
    try {
      const res = await fetch(url('/sync/restore/from-backup'), {
        method: 'POST',
        headers: { origin: TEST_ORIGIN, 'idempotency-key': 'anon-restore' },
        body: upload(),
      });
      expect(res.status).toBe(401);
      expect(spy).not.toHaveBeenCalled();
      expect(timeoutCalls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test(
    'a sign-in whose provider answers slowly still finishes',
    async () => {
      const { CONFIG } = await import('../config');
      const { githubApp, githubAuthProvider } = await import('../api/auth/providers/github');
      const saved = {
        id: githubApp.clientId,
        secret: githubApp.clientSecret,
        noLimit: CONFIG.disableRateLimit,
      };
      githubApp.clientId = 'id';
      githubApp.clientSecret = 'secret';
      (CONFIG as unknown as { disableRateLimit: boolean }).disableRateLimit = true;
      const spies = [
        spyOn(githubAuthProvider, 'validateAuthorizationCode').mockImplementation(async () => {
          await Bun.sleep(SLOW_MS / 2);
          return { accessToken: 't' };
        }),
        spyOn(githubAuthProvider, 'fetchUserInfo').mockImplementation(async () => {
          await Bun.sleep(SLOW_MS / 2);
          return { providerAccountId: 'gh-1', email: 'slow@example.com', displayName: 'Slow' };
        }),
      ];
      try {
        const start = await fetch(url('/auth/login/github'), { redirect: 'manual' });
        const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
        const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
        const res = await fetch(url(`/auth/callback/github?code=c&state=${state}`), {
          headers: { cookie },
          redirect: 'manual',
        });
        expect(res.status).toBe(302);
        expect(res.headers.get('location') ?? '').not.toContain('auth_error');
        expect(timeoutCalls).toEqual([0, SERVER_IDLE_TIMEOUT_SECONDS]);
      } finally {
        for (const spy of spies) spy.mockRestore();
        githubApp.clientId = saved.id;
        githubApp.clientSecret = saved.secret;
        (CONFIG as unknown as { disableRateLimit: boolean }).disableRateLimit = saved.noLimit;
      }
    },
    SLOW_TEST_TIMEOUT_MS
  );
});
