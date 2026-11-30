import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../app-context';
import { sessions } from '../../db/schema';
import { coarseNetworkOf, getClientIp } from '../../utils/client-ip';
import { deviceLabelOf } from '../../utils/device-label';
import { logger } from '../../utils/logger';
import { storedSessionId } from './session-id';

export const LAST_SEEN_STEP_SECONDS = 5 * 60;
export const INSTALLED_APP_HEADER = 'X-Vroom-App';

export interface SessionDetails {
  createdAt: number;
  lastSeenAt: number;
  device: string | null;
  network: string | null;
  signInMethod: string;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function sessionDetailsOf(c: Context | null, signInMethod: string): SessionDetails {
  const now = nowSeconds();
  return {
    createdAt: now,
    lastSeenAt: now,
    device: c ? deviceLabelOf(c.req.header('user-agent')) : null,
    network: c ? coarseNetworkOf(getClientIp(c)) : null,
    signInMethod,
  };
}

export async function markSessionSeen(sessionId: string): Promise<void> {
  try {
    await appContext()
      .asyncDb.update(sessions)
      .set({ lastSeenAt: nowSeconds() })
      .where(eq(sessions.id, storedSessionId(sessionId)));
  } catch {
    logger.warn('Could not record when a sign-in session was last used');
  }
}

export async function markInstalledApp(c: Context, sessionId: string): Promise<void> {
  if (c.req.header(INSTALLED_APP_HEADER) !== 'installed') return;
  try {
    await appContext()
      .asyncDb.update(sessions)
      .set({ installedApp: true })
      .where(and(eq(sessions.id, storedSessionId(sessionId)), eq(sessions.installedApp, false)));
  } catch {
    logger.warn('Could not record that a sign-in session is the installed app');
  }
}
