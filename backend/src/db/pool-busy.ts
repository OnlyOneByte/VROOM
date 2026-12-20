export interface PoolWait {
  waitMs: number;
  poolSize: number;
}

export class PoolBusyError extends Error {
  constructor(readonly wait: PoolWait) {
    super('No Postgres connection came free in time');
    this.name = 'PoolBusyError';
  }
}

export function poolBusyCause(err: unknown): PoolBusyError | undefined {
  if (err instanceof PoolBusyError) return err;
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof PoolBusyError ? cause : undefined;
}
