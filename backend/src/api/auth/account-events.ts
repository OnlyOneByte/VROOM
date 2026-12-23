import { and, desc, eq, lt, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import type { AppHandle } from '../../db/handle';
import { accountEvents, sessions } from '../../db/schema';
import { DemoReadOnlyError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { logger } from '../../utils/logger';
import { DEMO_USER_ID } from './demo';
import { sessionHandleOf, storedSessionId } from './session-id';

export type AccountEventKind =
  | 'signed_in_new_browser'
  | 'method_linked'
  | 'method_unlinked'
  | 'session_ended'
  | 'other_sessions_ended'
  | 'account_disabled'
  | 'account_enabled'
  | 'signed_out_by_admin'
  | 'deletion_requested'
  | 'deletion_cancelled';

export interface AccountEventDetails {
  device?: string | null;
  network?: string | null;
  signInMethod?: string | null;
  count?: number | null;
  sessionId?: string | null;
}

export const ACCOUNT_EVENT_KEEP_DAYS = 90;
export const ACCOUNT_EVENT_LIST_LIMIT = 50;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function recordAccountEvent(
  userId: string,
  kind: AccountEventKind,
  details: AccountEventDetails = {},
  db: AppHandle = appContext().asyncDb
): Promise<void> {
  if (userId === DEMO_USER_ID) return;
  try {
    await db.insert(accountEvents).values({
      userId,
      kind,
      occurredAt: nowSeconds(),
      device: details.device ?? null,
      network: details.network ?? null,
      signInMethod: details.signInMethod ?? null,
      count: details.count ?? null,
      sessionId: details.sessionId ?? null,
    });
  } catch {
    logger.warn('Could not record an account security event');
  }
}

export async function hasSignedInFrom(
  userId: string,
  device: string | null,
  exceptSession: string
): Promise<boolean> {
  if (device === null) return true;
  try {
    const db = appContext().asyncDb;
    const [event] = await db
      .select({ id: accountEvents.id })
      .from(accountEvents)
      .where(
        and(
          eq(accountEvents.userId, userId),
          eq(accountEvents.kind, 'signed_in_new_browser'),
          eq(accountEvents.device, device)
        )
      )
      .limit(1);
    if (event) return true;
    const [session] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          eq(sessions.device, device),
          ne(sessions.id, exceptSession)
        )
      )
      .limit(1);
    return session !== undefined;
  } catch {
    logger.warn('Could not check whether a sign-in came from a new browser');
    return true;
  }
}

export function accountEventsOf(userId: string) {
  return appContext()
    .asyncDb.select({
      id: accountEvents.id,
      kind: accountEvents.kind,
      occurredAt: accountEvents.occurredAt,
      device: accountEvents.device,
      network: accountEvents.network,
      signInMethod: accountEvents.signInMethod,
      count: accountEvents.count,
      sessionId: sessions.id,
    })
    .from(accountEvents)
    .leftJoin(
      sessions,
      and(eq(sessions.id, accountEvents.sessionId), eq(sessions.userId, accountEvents.userId))
    )
    .where(eq(accountEvents.userId, userId))
    .orderBy(desc(accountEvents.occurredAt))
    .limit(ACCOUNT_EVENT_LIST_LIMIT);
}

export async function purgeOldAccountEvents(): Promise<void> {
  const cutoff = nowSeconds() - ACCOUNT_EVENT_KEEP_DAYS * 24 * 60 * 60;
  await appContext().asyncDb.delete(accountEvents).where(lt(accountEvents.occurredAt, cutoff));
}

export const accountEventRoutes = new Hono();

accountEventRoutes.get('/', requireAuth, authorize(ownAccount), async (c) => {
  const user = c.get('user');
  if (user.id === DEMO_USER_ID) throw new DemoReadOnlyError();
  const currentStored = storedSessionId(c.get('session').id);
  const data = (await accountEventsOf(user.id)).map(({ sessionId, ...event }) => ({
    ...event,
    session: sessionId
      ? { id: sessionHandleOf(sessionId), current: sessionId === currentStored }
      : null,
  }));
  return c.json({ success: true, data });
});
