import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ConflictError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { type RestorePhase, type RestoreResponse, restoreService } from '../restore';

const TEST_ORIGIN = 'http://localhost:3000';
const ASYNC = { prefer: 'respond-async' };

interface Envelope<T> {
  data: T;
  error?: { code: string; message: string };
}

interface JobView {
  jobId: string;
  state: 'running' | 'done' | 'failed';
  phase: RestorePhase | null;
  result?: { success: boolean; marker?: string };
  error?: { status: number; code: string; message: string };
}

function backupForm(): FormData {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(16)], 'backup.zip', { type: 'application/zip' }));
  form.append('mode', 'merge');
  return form;
}

describe('restoring as a job the page can poll', () => {
  let ctx: TestApp;
  let finish: (result: RestoreResponse) => void;
  let fail: (error: Error) => void;
  let reportPhase: (phase: RestorePhase) => void;
  let restoreSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    ctx = await createTestApp();
    restoreSpy = spyOn(restoreService, 'restoreFromBackup').mockImplementation(
      (_userId, _file, _mode, _signal, onPhase) =>
        new Promise((resolve, reject) => {
          reportPhase = (phase) => onPhase?.(phase);
          finish = resolve;
          fail = reject;
          onPhase?.('reading');
        })
    );
  }, SETUP_TIMEOUT_MS);

  afterEach(async () => {
    finish?.({ success: true } as unknown as RestoreResponse);
    await Bun.sleep(0);
    await Bun.sleep(0);
    restoreSpy.mockRestore();
    ctx.close();
  });

  const startRestore = (
    key: string,
    headers: Record<string, string> = ASYNC,
    cookie = ctx.cookie
  ) =>
    ctx.app.request('/api/v1/sync/restore/from-backup', {
      method: 'POST',
      headers: { cookie, origin: TEST_ORIGIN, 'idempotency-key': key, ...headers },
      body: backupForm(),
    });

  const status = async (jobId: string, cookie = ctx.cookie) => {
    const res = await ctx.app.request(`/api/v1/sync/restore/jobs/${jobId}`, {
      headers: { cookie },
    });
    return { status: res.status, job: ((await res.json()) as Envelope<JobView>).data };
  };

  async function started(key: string): Promise<string> {
    const res = await startRestore(key);
    expect(res.status, await res.clone().text()).toBe(202);
    const job = ((await res.json()) as Envelope<JobView>).data;
    expect(job.state).toBe('running');
    return job.jobId;
  }

  test('answers at once with a job, reports the phase, then the real result', async () => {
    const jobId = await started('job-ok');

    expect((await status(jobId)).job).toMatchObject({ state: 'running', phase: 'reading' });
    reportPhase('restoring');
    expect((await status(jobId)).job.phase).toBe('restoring');

    finish({ success: true, marker: 'restored' } as unknown as RestoreResponse);
    await Bun.sleep(0);
    expect((await status(jobId)).job).toMatchObject({
      state: 'done',
      result: { success: true, marker: 'restored' },
    });
  });

  test('a restore that fails reports the same error the request would have answered', async () => {
    const jobId = await started('job-fails');
    fail(new ConflictError('Two records in this backup clash'));
    await Bun.sleep(0);
    await Bun.sleep(0);

    const { job } = await status(jobId);
    expect(job.state).toBe('failed');
    expect(job.error).toMatchObject({ status: 409, message: 'Two records in this backup clash' });
  });

  test('only the user who started it can read a job', async () => {
    const jobId = await started('job-private');
    const other = await createInvitee(ctx, 'job-stranger');
    expect((await status(jobId, other.cookie)).status).toBe(404);
    expect((await status(jobId)).status).toBe(200);
  });

  test('the job keeps its place in the one-restore-at-a-time limit until it ends', async () => {
    await started('job-holds-slot');
    expect((await startRestore('second-while-running')).status).toBe(429);

    finish({ success: true } as unknown as RestoreResponse);
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect((await startRestore('second-after')).status).toBe(202);
  });

  test('retrying the same request returns the same job instead of restoring twice', async () => {
    const first = await started('job-retry');
    finish({ success: true } as unknown as RestoreResponse);
    await Bun.sleep(0);
    await Bun.sleep(0);

    const again = await startRestore('job-retry');
    expect(again.status).toBe(202);
    expect(((await again.json()) as Envelope<JobView>).data.jobId).toBe(first);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  test('without the Prefer header the request still waits and answers with the result', async () => {
    restoreSpy.mockResolvedValueOnce({ success: true, marker: 'direct' } as never);
    const res = await startRestore('sync-restore', {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as Envelope<{ marker: string }>).data.marker).toBe('direct');
  });
});
