import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../app-context';
import { sessions } from '../../db/schema';
import { coarseNetworkOf, getClientIp } from '../../utils/client-ip';
import { deviceLabelOf } from '../../utils/device-label';
import { storedSessionId } from './session-id';

export const LAST_SEEN_STEP_SECONDS = 5 * 60;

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
  const now = nowSeconds();
  await appContext()
    .asyncDb.update(sessions)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(sessions.id, storedSessionId(sessionId)),
        or(isNull(sessions.lastSeenAt), lt(sessions.lastSeenAt, now - LAST_SEEN_STEP_SECONDS))
      )
    );
}
