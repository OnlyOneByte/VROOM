import type { Context, MiddlewareHandler, Next } from 'hono';
import { activityTracker as userActivityTracker } from '../api/sync/activity-tracker';
import { filterEnabledProviders, loadProviderTypes } from '../api/sync/backup-orchestrator';
import { repos } from '../app-context';
import { markSafeBeforeSession } from '../permissions/route-guard';
import type { BackupConfig } from '../types';
import { logger } from '../utils/logger';

const inFlight = new Set<Promise<void>>();

export async function activityChecksSettled(): Promise<void> {
  await Promise.all(inFlight);
}

async function armInactivityBackup(userId: string): Promise<void> {
  const settings = await repos().preferences.getOrCreate(userId);
  const backupConfig = settings.backupConfig as BackupConfig | null;
  if (!settings.syncOnInactivity || !backupConfig?.providers) return;
  const providerTypes = await loadProviderTypes(userId);
  if (filterEnabledProviders(backupConfig, providerTypes).length > 0) {
    userActivityTracker.recordActivity(userId, settings.syncInactivityMinutes);
  }
}

export const activityTracker: MiddlewareHandler = async (c, next) => {
  await next();

  const user = c.get('user');
  if (!user) return;

  const path = c.req.path;
  const shouldTrack =
    (path.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) ||
    path.startsWith('/auth/');
  if (!shouldTrack) return;

  const check = armInactivityBackup(user.id).catch((error: unknown) => {
    logger.error('Activity tracking failed', { userId: user.id, error });
  });
  inFlight.add(check);
  void check.finally(() => inFlight.delete(check));
};

const unchangedRequests = new WeakSet<Context>();

export function markNothingChanged(c: Context): void {
  unchangedRequests.add(c);
}

export async function changeTracker(c: Context, next: Next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    return next();
  }

  await next();

  if (c.res.status >= 200 && c.res.status < 300 && !unchangedRequests.has(c)) {
    const user = c.get('user');
    if (user?.id) {
      userActivityTracker.markDataChanged(user.id).catch((error) => {
        logger.error('Failed to mark data changed', { userId: user.id, error });
      });
    }
  }
}

markSafeBeforeSession(changeTracker);
