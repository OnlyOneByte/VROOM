import type { Expense, ReminderNotification } from '../../db/schema';
import { ValidationError } from '../../errors';
import { logger } from '../../utils/logger';

export interface TriggerResult {
  createdExpenses: Expense[];
  notifications: ReminderNotification[];
  skipped: Array<{ reminderId: string; reason: string; message?: string }>;
}

const SKIP_ERROR_MESSAGE = 'This reminder could not be processed. Try again later.';

export function pushSkipError(
  result: TriggerResult,
  reminderId: string,
  reason: string,
  error: unknown
): void {
  logger.error('Reminder trigger skipped a reminder after an error', {
    reminderId,
    reason,
    error: error instanceof Error ? error.message : String(error),
  });
  result.skipped.push({
    reminderId,
    reason,
    message: error instanceof ValidationError ? error.message : SKIP_ERROR_MESSAGE,
  });
}

export function pushReminderSkipError(
  result: TriggerResult,
  reminderId: string,
  error: unknown
): void {
  pushSkipError(result, reminderId, 'error', error);
}

export function pushConcurrentTriggerSkip(result: TriggerResult, reminderId: string): void {
  result.skipped.push({ reminderId, reason: 'concurrent_trigger' });
}
