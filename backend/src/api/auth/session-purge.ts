import { appContext } from '../../app-context';
import { logger } from '../../utils/logger';
import { purgeOldAccountEvents } from './account-events';

const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_PURGE_DELAY_MS = 60 * 1000;

let purgeInterval: ReturnType<typeof setInterval> | null = null;
let firstPurge: ReturnType<typeof setTimeout> | null = null;

export async function purgeExpiredSessions(): Promise<void> {
  try {
    await appContext().lucia.deleteExpiredSessions();
  } catch (error) {
    logger.error('Expired session cleanup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    await purgeOldAccountEvents();
  } catch (error) {
    logger.error('Old account event cleanup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function startSessionPurge(): void {
  if (purgeInterval) return;
  firstPurge = setTimeout(() => void purgeExpiredSessions(), FIRST_PURGE_DELAY_MS);
  purgeInterval = setInterval(() => void purgeExpiredSessions(), PURGE_INTERVAL_MS);
}

export function stopSessionPurge(): void {
  if (firstPurge) clearTimeout(firstPurge);
  if (purgeInterval) clearInterval(purgeInterval);
  firstPurge = null;
  purgeInterval = null;
}
