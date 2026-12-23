import { and, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { dbCapabilities } from '../../db/dialect/active';
import { rawAll } from '../../db/dialect/index';
import type { AppHandle } from '../../db/handle';
import { sessions } from '../../db/schema';

export function ownSessions(db: AppHandle, userId: string) {
  return db
    .select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      device: sessions.device,
      network: sessions.network,
      signInMethod: sessions.signInMethod,
      installedApp: sessions.installedApp,
    })
    .from(sessions)
    .where(eq(sessions.userId, userId))
    .orderBy(desc(sessions.lastSeenAt), desc(sessions.createdAt));
}

export async function holdSignInMethods(tx: AppHandle, userId: string): Promise<void> {
  if (dbCapabilities().rowLocks) {
    await rawAll(tx, sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
  }
}

export async function endSessionsStartedBy(
  tx: AppHandle,
  userId: string,
  signInMethod: string,
  keepStored: string
): Promise<void> {
  await tx
    .delete(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        ne(sessions.id, keepStored),
        or(eq(sessions.signInMethod, signInMethod), isNull(sessions.signInMethod))
      )
    );
}

export function endOtherSessions(db: AppHandle, userId: string, keepStored: string) {
  return db
    .delete(sessions)
    .where(and(eq(sessions.userId, userId), ne(sessions.id, keepStored)))
    .returning({ id: sessions.id });
}

export function endSession(db: AppHandle, userId: string, storedId: string) {
  return db
    .delete(sessions)
    .where(and(eq(sessions.id, storedId), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
}

export async function deleteSession(db: AppHandle, storedId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, storedId));
}
