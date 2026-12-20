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

const MAX_DEPTH = 5;

function wrapped(err: Error): unknown[] {
  const details = (err as { details?: unknown }).details;
  return [err.cause, details];
}

export function poolBusyCause(err: unknown, depth = 0): PoolBusyError | undefined {
  if (err instanceof PoolBusyError) return err;
  if (!(err instanceof Error) || depth >= MAX_DEPTH) return undefined;
  for (const inner of wrapped(err)) {
    const found = poolBusyCause(inner, depth + 1);
    if (found) return found;
  }
  return undefined;
}
