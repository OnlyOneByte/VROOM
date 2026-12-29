import { appContext } from '../../app-context';
import { markJobRun, markJobStarted, markJobStopped } from '../../utils/job-status';
import { logger } from '../../utils/logger';
import { purgeExpiredTripLocations } from '../trips/retention';
import { purgeOldAccountEvents } from './account-events';
import { copyPhotosForPendingDeletions } from './deletion-photo-copy';
import { purgeDueDeletions } from './deletion-purge';

const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FIRST_PURGE_DELAY_MS = 60 * 1000;

let purgeInterval: ReturnType<typeof setInterval> | null = null;
let firstPurge: ReturnType<typeof setTimeout> | null = null;

async function cleanupStep(
  failure: string,
  run: () => Promise<boolean | undefined>
): Promise<boolean> {
  try {
    return (await run()) !== false;
  } catch (error) {
    logger.error(failure, {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function purgeExpiredSessions(): Promise<void> {
  const steps = [
    await cleanupStep('Expired session cleanup failed', async () => {
      await appContext().sessions.deleteExpired();
      return true;
    }),
    await cleanupStep('Old account event cleanup failed', async () => {
      await purgeOldAccountEvents();
      return true;
    }),
    await cleanupStep('Expired trip check-in cleanup failed', async () => {
      await purgeExpiredTripLocations();
      return true;
    }),
    await cleanupStep('Photo copy for pending account deletions failed', async () => {
      await copyPhotosForPendingDeletions();
      return true;
    }),
    await cleanupStep(
      'Due account deletion failed',
      async () => (await purgeDueDeletions()).failed === 0
    ),
  ];
  markJobRun('session_cleanup', steps.every(Boolean));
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
