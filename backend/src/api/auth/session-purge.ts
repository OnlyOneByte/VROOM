import { appContext } from '../../app-context';
import { markJobRun, markJobStarted, markJobStopped } from '../../utils/job-status';
import { logger } from '../../utils/logger';
import { purgeExpiredTripLocations } from '../trips/retention';
import { purgeOldAccountEvents } from './account-events';
import { purgeDueDeletions } from './deletion-purge';

const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_PURGE_DELAY_MS = 60 * 1000;

let purgeInterval: ReturnType<typeof setInterval> | null = null;
let firstPurge: ReturnType<typeof setTimeout> | null = null;

export async function purgeExpiredSessions(): Promise<void> {
  let ok = true;
  try {
    await appContext().lucia.deleteExpiredSessions();
  } catch (error) {
    ok = false;
    logger.error('Expired session cleanup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    await purgeOldAccountEvents();
  } catch (error) {
    ok = false;
    logger.error('Old account event cleanup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    await purgeExpiredTripLocations();
  } catch (error) {
    ok = false;
    logger.error('Expired trip check-in cleanup failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    if ((await purgeDueDeletions()).failed > 0) ok = false;
  } catch (error) {
    ok = false;
    logger.error('Due account deletion failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  markJobRun('session_cleanup', ok);
}

export function startSessionPurge(): void {
  if (purgeInterval) return;
  firstPurge = setTimeout(() => void purgeExpiredSessions(), FIRST_PURGE_DELAY_MS);
  purgeInterval = setInterval(() => void purgeExpiredSessions(), PURGE_INTERVAL_MS);
  markJobStarted('session_cleanup');
}

export function stopSessionPurge(): void {
  if (firstPurge) clearTimeout(firstPurge);
  if (purgeInterval) clearInterval(purgeInterval);
  firstPurge = null;
  purgeInterval = null;
  markJobStopped('session_cleanup');
}
