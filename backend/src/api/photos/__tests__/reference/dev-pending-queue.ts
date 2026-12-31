import { and, asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { AppDb } from '../../../../db/handle';
import { type PhotoRef, photoRefs, userProviders } from '../../../../db/schema';

export const DEV_PENDING_QUEUE_SHA = '74879c07e26ea61c526fc98dc56fca5c051c9563';

export class DevPendingQueue {
  private providersSeenUpdatedAt: number | null = null;

  constructor(private readonly db: AppDb) {}

  async findPendingOrFailed(limit: number): Promise<PhotoRef[]> {
    const queued = await this.db
      .select(getTableColumns(photoRefs))
      .from(photoRefs)
      .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
      .where(
        and(inArray(photoRefs.status, ['pending', 'failed']), sql`${photoRefs.retryCount} < 3`)
      )
      .orderBy(
        sql`row_number() over (partition by ${userProviders.userId} order by ${photoRefs.createdAt}, ${photoRefs.id})`,
        asc(photoRefs.createdAt),
        asc(photoRefs.id)
      )
      .limit(limit);
    if (queued.length >= limit) return queued;
    return [...queued, ...(await this.findRevivedSinceProviderUpdate(limit - queued.length))];
  }

  private async findRevivedSinceProviderUpdate(limit: number): Promise<PhotoRef[]> {
    const [{ latest }] = await this.db
      .select({ latest: sql<number | null>`max(${userProviders.updatedAt})` })
      .from(userProviders)
      .where(eq(userProviders.domain, 'storage'));
    if (latest === null || latest === this.providersSeenUpdatedAt) return [];

    const revived = await this.db
      .select()
      .from(photoRefs)
      .where(
        and(
          eq(photoRefs.status, 'failed'),
          sql`${photoRefs.retryCount} >= 3`,
          sql`EXISTS (
            SELECT 1 FROM photo_refs AS involved
            JOIN user_providers AS provider ON provider.id = involved.provider_id
            WHERE (involved.id = ${photoRefs.id}
                OR (involved.photo_id = ${photoRefs.photoId} AND involved.status = 'active'))
              AND provider.updated_at > COALESCE(${photoRefs.syncedAt}, ${photoRefs.createdAt}, 0)
          )`
        )
      )
      .orderBy(asc(photoRefs.createdAt))
      .limit(limit);
    if (revived.length === 0) this.providersSeenUpdatedAt = latest;
    return revived;
  }
}
