import { and, eq, exists, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { sessions, userProviders, users } from '../../db/schema';
import { clearDeletion } from './deletion';
import { storedSessionId } from './session-id';
import { holdSignInMethods } from './session-routes';

type Lucia = ReturnType<typeof appContext>['lucia'];
type SignInSession = Awaited<ReturnType<Lucia['createSession']>>;
type SessionDetails = Parameters<Lucia['createSession']>[1];

export function confirmSignIn(
  userId: string,
  signInMethod: string,
  providerAccountId: string,
  storedId: string
): Promise<boolean> {
  return appContext().asyncDb.transaction(async (tx) => {
    await holdSignInMethods(tx, userId);
    const [owner] = await tx
      .select({
        disabledAt: users.disabledAt,
        sessionLive: sql<boolean>`${exists(
          tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, storedId))
        )}`.mapWith(Boolean),
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const [link] = await tx
      .select({ id: userProviders.id })
      .from(userProviders)
      .where(
        and(
          eq(userProviders.userId, userId),
          eq(userProviders.domain, 'auth'),
          eq(userProviders.providerType, signInMethod),
          eq(userProviders.providerAccountId, providerAccountId)
        )
      )
      .limit(1);
    const allowed =
      link !== undefined && owner !== undefined && owner.disabledAt === null && owner.sessionLive;
    if (!allowed) await tx.delete(sessions).where(eq(sessions.id, storedId));
    else await clearDeletion(tx, userId);
    return allowed;
  });
}

async function accountExists(userId: string): Promise<boolean> {
  const found = await appContext()
    .asyncDb.select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return found.length > 0;
}

async function sessionWhileAccountExists(
  userId: string,
  details: SessionDetails
): Promise<SignInSession | null> {
  try {
    return await appContext().lucia.createSession(userId, details);
  } catch (error) {
    if (await accountExists(userId)) throw error;
    return null;
  }
}

export async function startConfirmedSession(
  userId: string,
  details: SessionDetails,
  signInMethod: string,
  providerAccountId: string
): Promise<SignInSession | null> {
  const session = await sessionWhileAccountExists(userId, details);
  if (!session) return null;
  const stored = storedSessionId(session.id);
  return (await confirmSignIn(userId, signInMethod, providerAccountId, stored)) ? session : null;
}
