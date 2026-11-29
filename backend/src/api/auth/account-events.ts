import { and, desc, eq, lt } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../app-context';
import type { AsyncHandle } from '../../db/async-sqlite';
import { accountEvents } from '../../db/schema';
import { DemoReadOnlyError } from '../../errors';
import { requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { logger } from '../../utils/logger';
import { DEMO_USER_ID } from './demo';

export type AccountEventKind =
  | 'signed_in_new_browser'
  | 'method_linked'
  | 'method_unlinked'
  | 'session_ended'
  | 'other_sessions_ended';

export interface AccountEventDetails {
  device?: string | null;
  network?: string | null;
  signInMethod?: string | null;
  count?: number | null;
}

export const ACCOUNT_EVENT_KEEP_DAYS = 90;
export const ACCOUNT_EVENT_LIST_LIMIT = 50;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function recordAccountEvent(
  userId: string,
  kind: AccountEventKind,
  details: AccountEventDetails = {},
  db: AsyncHandle = appContext().asyncDb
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
    });
  } catch {
    logger.warn('Could not record an account security event');
  }
}

export async function hasSignedInFrom(userId: string, device: string | null): Promise<boolean> {
  if (device === null) return false;
  const [seen] = await appContext()
    .asyncDb.select({ id: accountEvents.id })
    .from(accountEvents)
    .where(
      and(
        eq(accountEvents.userId, userId),
        eq(accountEvents.kind, 'signed_in_new_browser'),
        eq(accountEvents.device, device)
      )
    )
    .limit(1);
  return seen !== undefined;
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
    })
    .from(accountEvents)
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
  return c.json({ success: true, data: await accountEventsOf(user.id) });
});
