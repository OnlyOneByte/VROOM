import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ConflictError, NotFoundError } from '../../../errors';
import { IDEMPOTENCY_KEPT_MS } from '../../../middleware/idempotency';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { type RestorePhase, type RestoreResponse, restoreService } from '../restore';
import {
  dropAllRestoreJobsForTests,
  FINISHED_JOB_KEPT_MS,
  finishedRestoreJobForTests,
  restoreJobStatus,
} from '../restore-jobs';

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

  test('repeating a job request without the Prefer header is refused, not answered with the job', async () => {
    await started('job-then-plain');
    finish({ success: true } as unknown as RestoreResponse);
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect((await startRestore('job-then-plain', {})).status).toBe(422);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  test.each(['Respond-Async', 'respond-async, wait=10'])(
    'a repeat spelling the preference as "%s" gets the same job back',
    async (prefer) => {
      const first = await started(`job-spelled-${prefer}`);
      finish({ success: true } as unknown as RestoreResponse);
      await Bun.sleep(0);
      await Bun.sleep(0);

      const again = await startRestore(`job-spelled-${prefer}`, { prefer });
      expect(again.status).toBe(202);
      expect(((await again.json()) as Envelope<JobView>).data.jobId).toBe(first);
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    }
  );

  test('a plain repeat that adds an unrelated preference gets the cached result', async () => {
    restoreSpy.mockResolvedValueOnce({ success: true, marker: 'once' } as never);
    expect((await startRestore('plain-then-other', {})).status).toBe(200);

    const again = await startRestore('plain-then-other', { prefer: 'return=minimal' });
    expect(again.status).toBe(200);
    expect(((await again.json()) as Envelope<{ marker: string }>).data.marker).toBe('once');
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  test('a plain request repeated with respond-async gets the cached result, not a second restore', async () => {
    restoreSpy.mockResolvedValueOnce({ success: true, marker: 'once' } as never);
    expect((await startRestore('plain-then-async', {})).status).toBe(200);

    const again = await startRestore('plain-then-async');
    expect(again.status).toBe(200);
    expect(((await again.json()) as Envelope<{ marker: string }>).data.marker).toBe('once');
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  test('a page on another allowed origin may send the Prefer header the job request needs', async () => {
    const res = await ctx.app.request('/api/v1/sync/restore/from-backup', {
      method: 'OPTIONS',
      headers: {
        origin: TEST_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'idempotency-key,prefer',
      },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe(TEST_ORIGIN);
    const allowed = (res.headers.get('access-control-allow-headers') ?? '')
      .split(',')
      .map((header) => header.trim().toLowerCase());
    expect(allowed).toEqual(expect.arrayContaining(['idempotency-key', 'prefer']));
  });

  test('without the Prefer header the request still waits and answers with the result', async () => {
    restoreSpy.mockResolvedValueOnce({ success: true, marker: 'direct' } as never);
    const res = await startRestore('sync-restore', {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as Envelope<{ marker: string }>).data.marker).toBe('direct');
  });
});

describe('how long finished restore jobs are kept', () => {
  const START = 1_800_000_000_000;
  let now: ReturnType<typeof spyOn>;

  beforeEach(() => {
    dropAllRestoreJobsForTests();
    now = spyOn(Date, 'now').mockReturnValue(START);
  });

  afterEach(() => {
    now.mockRestore();
    dropAllRestoreJobsForTests();
  });

  const jobId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const isKept = (userId: string, id: string) => {
    try {
      restoreJobStatus(userId, id);
      return true;
    } catch (error) {
      expect(error).toBeInstanceOf(NotFoundError);
      return false;
    }
  };

  test('a finished job is kept as long as a repeated request is answered from cache, then dropped', () => {
    finishedRestoreJobForTests('user-a', jobId(1), { success: true });

    now.mockReturnValue(START + FINISHED_JOB_KEPT_MS);
    expect(isKept('user-a', jobId(1))).toBe(true);
    expect(FINISHED_JOB_KEPT_MS).toBe(IDEMPOTENCY_KEPT_MS);

    now.mockReturnValue(START + FINISHED_JOB_KEPT_MS + 1);
    expect(isKept('user-a', jobId(1))).toBe(false);
  });

  test('each user keeps their last five finished jobs, and other users are not affected', () => {
    finishedRestoreJobForTests('user-b', jobId(9), { success: true });
    for (let n = 1; n <= 6; n++) {
      now.mockReturnValue(START + n * 1000);
      finishedRestoreJobForTests('user-a', jobId(n), { success: true });
    }

    expect(isKept('user-a', jobId(1))).toBe(false);
    for (let n = 2; n <= 6; n++) expect(isKept('user-a', jobId(n))).toBe(true);
    expect(isKept('user-b', jobId(9))).toBe(true);
  });
});
