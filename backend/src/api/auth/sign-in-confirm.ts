import { and, eq, exists, sql } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { sessions, userProviders, users } from '../../db/schema';
import { cancelPendingDeletion } from './deletion';
import { holdSignInMethods } from './session-routes';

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
    else await cancelPendingDeletion(tx, userId);
    return allowed;
  });
}
