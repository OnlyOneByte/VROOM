export const JOB_NAMES = [
  'reminders',
  'session_cleanup',
  'photo_sync',
  'community_stats',
  'community_collector',
] as const;

export type JobName = (typeof JOB_NAMES)[number];

export interface JobStatus {
  name: JobName;
  running: boolean;
  lastRunAt: string | null;
  lastOk: boolean | null;
}

const state = new Map<
  JobName,
  { running: boolean; lastRunAt: Date | null; lastOk: boolean | null }
>(JOB_NAMES.map((name) => [name, { running: false, lastRunAt: null, lastOk: null }]));

export function markJobStarted(name: JobName): void {
  const job = state.get(name);
  if (job) job.running = true;
}

export function markJobStopped(name: JobName): void {
  const job = state.get(name);
  if (job) job.running = false;
}

export function markJobRun(name: JobName, ok: boolean): void {
  const job = state.get(name);
  if (!job) return;
  job.lastRunAt = new Date();
  job.lastOk = ok;
}

export function jobStatuses(): JobStatus[] {
  return JOB_NAMES.map((name) => {
    const job = state.get(name);
    return {
      name,
      running: job?.running ?? false,
      lastRunAt: job?.lastRunAt?.toISOString() ?? null,
      lastOk: job?.lastOk ?? null,
    };
  });
}

export function resetJobStatusesForTest(): void {
  for (const job of state.values()) {
    job.running = false;
    job.lastRunAt = null;
    job.lastOk = null;
  }
}
