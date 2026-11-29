import { createHash } from 'node:crypto';
import { eq, notLike } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { sessions } from '../../db/schema';

export const STORED_SESSION_PREFIX = 'h1:';

export function storedSessionId(sessionId: string): string {
  return `${STORED_SESSION_PREFIX}${createHash('sha256').update(sessionId).digest('hex')}`;
}

export async function hashStoredSessionIds(asyncDb: AsyncAppDatabase): Promise<number> {
  return asyncDb.transaction(async (tx) => {
    const plain = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(notLike(sessions.id, `${STORED_SESSION_PREFIX}%`));
    for (const { id } of plain) {
      await tx
        .update(sessions)
        .set({ id: storedSessionId(id) })
        .where(eq(sessions.id, id));
    }
    return plain.length;
  });
}
