import { logger } from '../../utils/logger';
import { WRITE_CONFLICT } from './write-statement';

const CONFLICT_REPLY = `invalid input syntax for type boolean: "${WRITE_CONFLICT}:`;

function causes(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let at: unknown = error; at instanceof Error && chain.length < 8; at = at.cause) {
    chain.push(at);
  }
  return chain;
}

export function rolledBackByServer(error: unknown): boolean {
  return causes(error).some(
    (at) =>
      at.message.startsWith(CONFLICT_REPLY) || (at as { severity?: unknown }).severity === 'ERROR'
  );
}

export async function unlessRolledBack<T>(what: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (!rolledBackByServer(error)) throw error;
    logger.warn(`One-statement insurance ${what} rolled back, using the transaction path`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
