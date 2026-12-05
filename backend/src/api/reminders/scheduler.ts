import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import { markJobRun, markJobStarted, markJobStopped } from '../../utils/job-status';
import { logger } from '../../utils/logger';
import { isValidTimeZone, zonedParts } from '../../utils/time-zone';
import { reminderTriggerService } from './trigger-service';

const DAY_MS = 86_400_000;

export interface ScheduleRun {
  processed: number;
  waiting: number;
  failed: number;
}

function localHour(now: Date, timeZone: string | undefined): number {
  return timeZone ? (zonedParts(now, timeZone).hour ?? 0) : now.getHours();
}

export async function runReminderSchedule(now: Date = new Date()): Promise<ScheduleRun> {
  const run: ScheduleRun = { processed: 0, waiting: 0, failed: 0 };
  const owners = await repos().reminders.findDueOwners(new Date(now.getTime() + DAY_MS));
  for (const owner of owners) {
    const timeZone = owner.timeZone && isValidTimeZone(owner.timeZone) ? owner.timeZone : undefined;
    if (localHour(now, timeZone) < CONFIG.reminderScheduler.startHour) {
      run.waiting += 1;
      continue;
    }
    try {
      await reminderTriggerService.processOverdueReminders(owner.userId, timeZone, now);
      run.processed += 1;
    } catch (error) {
      run.failed += 1;
      logger.warn('Reminder scheduler: one account could not be processed', {
        userId: owner.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return run;
}

let intervalId: ReturnType<typeof setInterval> | null = null;
let firstRunId: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;

export function runReminderTick(): Promise<void> {
  if (running) return running;
  running = runReminderSchedule()
    .then((run) => {
      markJobRun('reminders', run.failed === 0);
      if (run.processed + run.failed > 0) logger.info('Reminder scheduler run', { ...run });
    })
    .catch((error) => {
      markJobRun('reminders', false);
      logger.error('Reminder scheduler: run failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      running = null;
    });
  return running;
}

function tick(): void {
  void runReminderTick();
}

export function startReminderScheduler(): void {
  const { enabled, intervalMs, firstRunDelayMs } = CONFIG.reminderScheduler;
  if (!enabled) {
    logger.info('Reminder scheduler off');
    return;
  }
  if (intervalId) return;
  firstRunId = setTimeout(tick, firstRunDelayMs);
  intervalId = setInterval(tick, intervalMs);
  markJobStarted('reminders');
  logger.info(`Reminder scheduler started (every ${intervalMs / 60_000} min)`);
}

export function stopReminderScheduler(): void {
  if (firstRunId) clearTimeout(firstRunId);
  if (intervalId) clearInterval(intervalId);
  firstRunId = null;
  intervalId = null;
  markJobStopped('reminders');
}
