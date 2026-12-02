import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { CONFIG } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { type RestoreResponse, restoreService } from '../restore';
import { RESTORE_PART_MAX_BYTES } from '../restore-body-limit';
import {
  addRestoreUploadPart,
  cancelRestoreUpload,
  dropAllRestoreUploadsForTests,
  expireIdleUploads,
  startRestoreUpload,
  UPLOAD_FIRST_PART_WAIT_MS,
  UPLOAD_IDLE_EXPIRY_MS,
  UPLOAD_MAX_AGE_MS,
} from '../restore-uploads';
import { UPLOAD_PREFIX } from '../temp-folders';

const BASE = '/api/v1/sync/restore/uploads';
const TEST_ORIGIN = 'http://localhost:3000';

interface Envelope<T> {
  data: T;
  error?: { code: string; message: string; details?: { nextPart?: number } };
}

interface Upload {
  uploadId: string;
  receivedBytes: number;
  nextPart: number;
  partMaxBytes: number;
  expiresInSeconds: number;
}

const backupBytes = (size: number) => Uint8Array.from({ length: size }, (_, i) => i % 251);

describe('restoring a backup uploaded in parts', () => {
  let ctx: TestApp;
  let restored: Buffer[];
  let restoreSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    ctx = await createTestApp();
    restored = [];
    restoreSpy = spyOn(restoreService, 'restoreFromBackup').mockImplementation(
      async (_userId, archive) => {
        restored.push(Buffer.from(archive));
        return { success: true } as unknown as RestoreResponse;
      }
    );
  }, SETUP_TIMEOUT_MS);

  afterEach(async () => {
    restoreSpy.mockRestore();
    await dropAllRestoreUploadsForTests();
    ctx.close();
  });

  const send = (
    method: string,
    path: string,
    body?: string | Uint8Array,
    headers: Record<string, string> = {},
    cookie = ctx.cookie
  ) =>
    ctx.app.request(`${BASE}${path}`, {
      method,
      headers: { cookie, origin: TEST_ORIGIN, ...headers },
      ...(body !== undefined && { body }),
    });

  const json = (value: unknown) => JSON.stringify(value);
  const asJson = { 'content-type': 'application/json' };

  async function start(size: number, cookie = ctx.cookie): Promise<Upload> {
    const res = await send('POST', '', json({ size }), asJson, cookie);
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as Envelope<Upload>).data;
  }

  const putPart = (id: string, part: number, bytes: Uint8Array, cookie = ctx.cookie) =>
    send(
      'PUT',
      `/${id}/parts/${part}`,
      bytes,
      { 'content-type': 'application/octet-stream' },
      cookie
    );

  const restore = (id: string, mode: string, key = `restore-${mode}`, cookie = ctx.cookie) =>
    send('POST', `/${id}/restore`, json({ mode }), { ...asJson, 'idempotency-key': key }, cookie);

  test('the parts are joined on disk and the restore reads the whole backup', async () => {
    const backup = backupBytes(3000);
    const upload = await start(backup.byteLength);
    expect(upload.partMaxBytes).toBe(RESTORE_PART_MAX_BYTES);

    expect((await putPart(upload.uploadId, 0, backup.subarray(0, 1200))).status).toBe(200);
    const last = await putPart(upload.uploadId, 1, backup.subarray(1200));
    expect(((await last.json()) as Envelope<Upload>).data).toMatchObject({
      receivedBytes: 3000,
      nextPart: 2,
      expiresInSeconds: UPLOAD_IDLE_EXPIRY_MS / 1000,
    });

    expect((await restore(upload.uploadId, 'preview')).status).toBe(200);
    expect((await restore(upload.uploadId, 'merge')).status).toBe(200);
    expect(restored.map((b) => Buffer.compare(b, Buffer.from(backup)))).toEqual([0, 0]);

    const afterMerge = await restore(upload.uploadId, 'merge', 'restore-again');
    expect(afterMerge.status, 'a finished restore removes its upload').toBe(404);
  });

  test('a restore from an upload can run as a job, and the upload goes once it is done', async () => {
    const backup = backupBytes(40);
    const upload = await start(backup.byteLength);
    await putPart(upload.uploadId, 0, backup);

    const res = await send('POST', `/${upload.uploadId}/restore`, json({ mode: 'merge' }), {
      ...asJson,
      'idempotency-key': 'as-a-job',
      prefer: 'respond-async',
    });
    expect(res.status).toBe(202);
    const { jobId } = ((await res.json()) as Envelope<{ jobId: string }>).data;

    let state = 'running';
    for (let poll = 0; poll < 50 && state === 'running'; poll++) {
      await Bun.sleep(5);
      const job = await ctx.app.request(`/api/v1/sync/restore/jobs/${jobId}`, {
        headers: { cookie: ctx.cookie },
      });
      state = ((await job.json()) as Envelope<{ state: string }>).data.state;
    }
    expect(state).toBe('done');
    expect(restored[0]?.equals(Buffer.from(backup))).toBe(true);
    const again = await restore(upload.uploadId, 'merge', 'again');
    expect(again.status, 'the upload is gone').toBe(404);
  });

  test('a part out of order, or sent twice, is refused and names the next part', async () => {
    const upload = await start(30);
    const early = await putPart(upload.uploadId, 1, backupBytes(10));
    expect(early.status).toBe(409);
    expect(((await early.json()) as Envelope<never>).error?.details?.nextPart).toBe(0);

    expect((await putPart(upload.uploadId, 0, backupBytes(10))).status).toBe(200);
    const again = await putPart(upload.uploadId, 0, backupBytes(10));
    expect(again.status).toBe(409);
    expect(((await again.json()) as Envelope<never>).error?.details?.nextPart).toBe(1);
  });

  test('the total is capped at the restore budget, and at the size given at the start', async () => {
    const tooBig = await send('POST', '', json({ size: CONFIG.backup.maxUploadSize + 1 }), asJson);
    expect(tooBig.status).toBe(413);
    expect(((await tooBig.json()) as Envelope<never>).error?.code).toBe('BACKUP_TOO_LARGE');

    const upload = await start(20);
    const over = await putPart(upload.uploadId, 0, backupBytes(25));
    expect(over.status).toBe(413);
    expect((await putPart(upload.uploadId, 0, backupBytes(20))).status, 'nothing was kept').toBe(
      200
    );
  });

  test('a part over the part size is refused before it is read', async () => {
    const upload = await start(RESTORE_PART_MAX_BYTES + 10);
    const res = await send('PUT', `/${upload.uploadId}/parts/0`, undefined, {
      'content-type': 'application/octet-stream',
      'content-length': String(RESTORE_PART_MAX_BYTES + 1),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as Envelope<never>).error?.code).toBe('BACKUP_TOO_LARGE');
  });

  test('a restore before every part has arrived is refused', async () => {
    const upload = await start(20);
    await putPart(upload.uploadId, 0, backupBytes(5));
    const res = await restore(upload.uploadId, 'preview');
    expect(res.status).toBe(409);
    expect(restoreSpy).not.toHaveBeenCalled();
  });

  test('another user cannot see, add to, restore or cancel an upload', async () => {
    const upload = await start(10);
    await putPart(upload.uploadId, 0, backupBytes(10));
    const other = await createInvitee(ctx, 'upload-stranger');

    expect((await putPart(upload.uploadId, 1, backupBytes(1), other.cookie)).status).toBe(404);
    expect((await restore(upload.uploadId, 'replace', 'stranger', other.cookie)).status).toBe(404);
    expect((await send('DELETE', `/${upload.uploadId}`, undefined, {}, other.cookie)).status).toBe(
      404
    );
    expect(restoreSpy).not.toHaveBeenCalled();
    expect((await restore(upload.uploadId, 'preview')).status, 'the owner still can').toBe(200);
  });

  test('a signed-out request is refused', async () => {
    const res = await ctx.app.request(BASE, {
      method: 'POST',
      headers: { origin: TEST_ORIGIN, ...asJson },
      body: json({ size: 10 }),
    });
    expect(res.status).toBe(401);
  });

  test('an abandoned upload expires and its folder is removed', async () => {
    const folders = async () =>
      (await readdir(tmpdir())).filter((name) => name.startsWith(UPLOAD_PREFIX)).length;
    const before = await folders();
    const upload = await start(10);
    expect(await folders()).toBe(before + 1);

    await expireIdleUploads(Date.now() + UPLOAD_IDLE_EXPIRY_MS + 1);

    expect(await folders()).toBe(before);
    expect((await putPart(upload.uploadId, 0, backupBytes(10))).status).toBe(404);
  });

  const uploadFolders = async () =>
    (await readdir(tmpdir())).filter((name) => name.startsWith(UPLOAD_PREFIX)).length;

  test('an upload that never gets its first part is dropped after two minutes', async () => {
    const before = await uploadFolders();
    const empty = await start(10);
    const started = await start(10);
    await putPart(started.uploadId, 0, backupBytes(5));

    await expireIdleUploads(Date.now() + UPLOAD_FIRST_PART_WAIT_MS + 5000);

    expect((await putPart(empty.uploadId, 0, backupBytes(10))).status).toBe(404);
    expect((await putPart(started.uploadId, 1, backupBytes(5))).status, 'still active').toBe(200);
    expect(await uploadFolders()).toBe(before + 1);
  });

  test('a slow first part that failed can still be sent again after two minutes', async () => {
    const startedAt = Date.now();
    const upload = await start(20);
    try {
      setSystemTime(new Date(startedAt + UPLOAD_FIRST_PART_WAIT_MS + 60_000));
      expect((await putPart(upload.uploadId, 0, backupBytes(25))).status, 'the part fails').toBe(
        413
      );
      await expireIdleUploads(Date.now() + 10_000);
    } finally {
      setSystemTime();
    }
    expect((await putPart(upload.uploadId, 0, backupBytes(20))).status).toBe(200);
  });

  test('cancelling while a part is still arriving removes the upload once the part ends', async () => {
    const before = await uploadFolders();
    const upload = await start(20);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowPart = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(backupBytes(5));
        await held;
        controller.enqueue(backupBytes(5));
        controller.close();
      },
    });

    const arriving = addRestoreUploadPart(ctx.user.id, upload.uploadId, 0, slowPart);
    await expect(cancelRestoreUpload(ctx.user.id, upload.uploadId)).resolves.toBeUndefined();
    expect((await putPart(upload.uploadId, 1, backupBytes(1))).status, 'gone at once').toBe(404);
    expect(await uploadFolders(), 'its folder stays while the part is written').toBe(before + 1);

    release();
    await arriving;
    expect(await uploadFolders(), 'and goes when the part ends').toBe(before);
  });

  test('cancelling during a restore removes the upload once the restore ends', async () => {
    const before = await uploadFolders();
    const upload = await start(10);
    await putPart(upload.uploadId, 0, backupBytes(10));
    let finish: () => void = () => {};
    let running: () => void = () => {};
    const restoreIsRunning = new Promise<void>((resolve) => {
      running = resolve;
    });
    restoreSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ success: true } as unknown as RestoreResponse);
          running();
        })
    );
    const restoring = restore(upload.uploadId, 'preview');
    await restoreIsRunning;

    expect((await send('DELETE', `/${upload.uploadId}`)).status).toBe(200);
    finish();
    expect((await restoring).status).toBe(200);
    expect(await uploadFolders()).toBe(before);
    expect((await restore(upload.uploadId, 'merge', 'after-cancel')).status).toBe(404);
  });

  test('an upload kept busy with activity still expires at its maximum age', async () => {
    const startedAt = Date.now();
    const upload = await start(30);
    try {
      expect(
        upload.expiresInSeconds,
        'a new upload with nothing sent has the first-part window'
      ).toBe(UPLOAD_FIRST_PART_WAIT_MS / 1000);
      setSystemTime(new Date(startedAt + UPLOAD_MAX_AGE_MS - 60_000));
      const late = await putPart(upload.uploadId, 0, backupBytes(10));
      expect(late.status).toBe(200);
      const { expiresInSeconds } = ((await late.json()) as Envelope<Upload>).data;
      expect(expiresInSeconds, 'near the age limit it reports that limit').toBeLessThanOrEqual(60);
      await expireIdleUploads(startedAt + UPLOAD_MAX_AGE_MS + 5000);
    } finally {
      setSystemTime();
    }
    expect((await putPart(upload.uploadId, 1, backupBytes(10))).status).toBe(404);
  });

  test('a user keeps at most two uploads; starting a third drops the oldest', async () => {
    const first = await start(10);
    const second = await start(10);
    const third = await start(10);
    expect((await putPart(first.uploadId, 0, backupBytes(10))).status).toBe(404);
    expect((await putPart(second.uploadId, 0, backupBytes(10))).status).toBe(200);
    expect((await putPart(third.uploadId, 0, backupBytes(10))).status).toBe(200);
  });

  test('uploads started at the same moment still respect the per-user and server limits', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => startRestoreUpload(ctx.user.id, 10))
    );
    const opened = results.filter((r) => r.status === 'fulfilled').length;
    expect(opened).toBeLessThanOrEqual(2);
    expect(opened).toBeGreaterThan(0);

    const others = await Promise.all([1, 2, 3, 4].map((n) => createInvitee(ctx, `crowd-${n}`)));
    const crowd = await Promise.allSettled(
      others.flatMap((other) => [
        startRestoreUpload(other.id, 10),
        startRestoreUpload(other.id, 10),
      ])
    );
    const open = opened + crowd.filter((r) => r.status === 'fulfilled').length;
    expect(open).toBeLessThanOrEqual(4);
  });

  test('a part that fails partway can be sent again, and the restore gets the right bytes', async () => {
    const backup = backupBytes(20);
    const upload = await start(20);
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(backup.subarray(0, 15));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const refused = await ctx.app.request(`${BASE}/${upload.uploadId}/parts/0`, {
      method: 'PUT',
      headers: { cookie: ctx.cookie, origin: TEST_ORIGIN },
      body: failing,
      duplex: 'half',
    } as RequestInit);
    expect(refused.status).toBe(413);

    expect((await putPart(upload.uploadId, 0, backup.subarray(0, 5))).status).toBe(200);
    expect((await putPart(upload.uploadId, 1, backup.subarray(5))).status).toBe(200);
    expect((await restore(upload.uploadId, 'preview')).status).toBe(200);
    expect(restored[0]?.equals(Buffer.from(backup))).toBe(true);
  });

  test('a part sent after every byte has arrived is refused', async () => {
    const upload = await start(10);
    await putPart(upload.uploadId, 0, backupBytes(10));
    expect((await putPart(upload.uploadId, 1, backupBytes(1))).status).toBe(409);
  });

  test('cancelling removes the upload', async () => {
    const upload = await start(10);
    expect((await send('DELETE', `/${upload.uploadId}`)).status).toBe(200);
    expect((await putPart(upload.uploadId, 0, backupBytes(10))).status).toBe(404);
  });

  test('a restore from an upload needs an Idempotency-Key', async () => {
    const upload = await start(10);
    await putPart(upload.uploadId, 0, backupBytes(10));
    const res = await send(
      'POST',
      `/${upload.uploadId}/restore`,
      json({ mode: 'preview' }),
      asJson
    );
    expect(res.status).toBe(400);
  });
});
