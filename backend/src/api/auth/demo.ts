import { and, eq, lte } from 'drizzle-orm';
import type { Context } from 'hono';
import { appContext } from '../../app-context';
import { sessions, users } from '../../db/schema';
import { assignServerRole } from '../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../permissions/roles';
import { seedGarage } from '../../scripts/seed';
import { logger } from '../../utils/logger';
import { demoGarageEnabled } from '../admin/server-features';
import { DEMO_USER_EMAIL, DEMO_USER_ID } from './demo-account';
import { DEMO_SESSION_PREFIX, demoSessionExpiresAt } from './demo-session-id';
import { sessionDetailsOf } from './session-details';
import { generateSessionToken, SESSION_COOKIE_NAME } from './session-store';
import { setSessionCookie } from './utils';

export { DEMO_USER_ID };

let demoReady = false;

export function isDemoAvailable(): boolean {
  return demoGarageEnabled() && demoReady;
}

let rebuilding: Promise<void> = Promise.resolve();

export function prepareDemoGarage(): Promise<void> {
  const next = rebuilding.then(rebuildDemoGarage, rebuildDemoGarage);
  rebuilding = next.catch(() => {});
  return next;
}

async function rebuildDemoGarage(): Promise<void> {
  const { asyncDb } = appContext();
  demoReady = false;
  await asyncDb.delete(users).where(eq(users.id, DEMO_USER_ID));
  if (!demoGarageEnabled()) return;
  await asyncDb.transaction(async (tx) => {
    await tx
      .insert(users)
      .values({ id: DEMO_USER_ID, email: DEMO_USER_EMAIL, displayName: 'Demo Garage' });
    await assignServerRole(tx, DEMO_USER_ID, DEMO_ROLE_KEY);
    await seedGarage(DEMO_USER_ID);
  });
  demoReady = true;
  logger.info('Demo garage is ready');
}

export async function startDemoSession(c: Context): Promise<Date> {
  const now = Date.now();
  await appContext()
    .asyncDb.delete(sessions)
    .where(and(eq(sessions.userId, DEMO_USER_ID), lte(sessions.expiresAt, Math.floor(now / 1000))));
  const sessionId = `${DEMO_SESSION_PREFIX}${now}_${generateSessionToken()}`;
  await appContext().sessions.create(DEMO_USER_ID, sessionDetailsOf(null, 'demo'), {
    sessionId,
  });
  const expiresAt = demoSessionExpiresAt(sessionId) as Date;
  setSessionCookie(c, SESSION_COOKIE_NAME, { id: sessionId, expiresAt });
  return expiresAt;
}
