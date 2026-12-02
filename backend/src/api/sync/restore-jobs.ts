import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import { NotFoundError } from '../../errors';
import { errorHandler } from '../../middleware/error-handler';
import { IDEMPOTENCY_KEPT_MS } from '../../middleware/idempotency';
import { holdConcurrencySlotsUntil } from '../../middleware/rate-limit';
import { logger } from '../../utils/logger';
import type { RestorePhase } from './restore';

export const FINISHED_JOB_KEPT_MS = IDEMPOTENCY_KEPT_MS;
const FINISHED_JOBS_KEPT_PER_USER = 5;

interface JobError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
}

interface RestoreJob {
  id: string;
  userId: string;
  state: 'running' | 'done' | 'failed';
  phase: RestorePhase | null;
  startedAt: number;
  finishedAt: number | null;
  result?: unknown;
  error?: JobError;
}

export interface RestoreJobView {
  jobId: string;
  state: RestoreJob['state'];
  phase: RestorePhase | null;
  elapsedSeconds: number;
  result?: unknown;
  error?: JobError;
}

const jobs = new Map<string, RestoreJob>();

function viewOf(job: RestoreJob): RestoreJobView {
  const end = job.finishedAt ?? Date.now();
  return {
    jobId: job.id,
    state: job.state,
    phase: job.phase,
    elapsedSeconds: Math.round((end - job.startedAt) / 1000),
    ...(job.state === 'done' && { result: job.result }),
    ...(job.state === 'failed' && { error: job.error }),
  };
}

function forgetOldJobs(userId: string, now = Date.now()): void {
  const finished = [...jobs.values()]
    .filter((job) => job.finishedAt !== null)
    .filter((job) => {
      const expired = now - (job.finishedAt as number) > FINISHED_JOB_KEPT_MS;
      if (expired) jobs.delete(job.id);
      return !expired && job.userId === userId;
    })
    .sort((a, b) => (a.finishedAt as number) - (b.finishedAt as number));
  while (finished.length > FINISHED_JOBS_KEPT_PER_USER) {
    jobs.delete((finished.shift() as RestoreJob).id);
  }
}

async function errorAsTheRouteWouldAnswer(c: Context, error: unknown): Promise<JobError> {
  const thrown = error instanceof Error ? error : new Error(String(error));
  const response = await errorHandler(thrown, c);
  const body = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string; details?: unknown };
  };
  return {
    status: response.status,
    code: body.error?.code ?? 'INTERNAL_ERROR',
    message: body.error?.message ?? 'The restore failed on the server',
    ...(body.error?.details !== undefined && { details: body.error.details }),
  };
}

export function wantsRestoreJob(c: Context): boolean {
  return /\brespond-async\b/i.test(c.req.header('prefer') ?? '');
}

export function startRestoreJob(
  c: Context,
  run: (onPhase: (phase: RestorePhase) => void) => Promise<unknown>
): RestoreJobView {
  const userId = c.get('user').id;
  forgetOldJobs(userId);
  const job: RestoreJob = {
    id: randomUUID(),
    userId,
    state: 'running',
    phase: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(job.id, job);
  const finished = run((phase) => {
    job.phase = phase;
  }).then(
    (result) => {
      job.result = result;
      job.state = 'done';
    },
    async (error: unknown) => {
      job.error = await errorAsTheRouteWouldAnswer(c, error).catch((formatError: unknown) => {
        logger.error('A restore job error could not be formatted', { error: formatError });
        return { status: 500, code: 'INTERNAL_ERROR', message: 'The restore failed on the server' };
      });
      job.state = 'failed';
    }
  );
  const settled = finished.finally(() => {
    job.finishedAt = Date.now();
  });
  holdConcurrencySlotsUntil(c, settled);
  return viewOf(job);
}

export function restoreJobStatus(userId: string, jobId: string): RestoreJobView {
  forgetOldJobs(userId);
  const job = jobs.get(jobId);
  if (!job || job.userId !== userId) throw new NotFoundError('Restore job');
  return viewOf(job);
}

export function finishedRestoreJobForTests(userId: string, jobId: string, result: unknown): void {
  jobs.set(jobId, {
    id: jobId,
    userId,
    state: 'done',
    phase: 'restoring',
    startedAt: Date.now(),
    finishedAt: Date.now(),
    result,
  });
}

export function dropAllRestoreJobsForTests(): void {
  jobs.clear();
}
