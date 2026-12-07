import { and, asc, count, eq } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { firstRow } from '../../db/first-row';
import {
  type CommunityCollectorState,
  communityCollector,
  communityStats,
  userPreferences,
} from '../../db/schema';
import { COMMUNITY_SCHEMA_VERSION, LOCAL_SCOPE } from './aggregator';
import { MAX_UPLOAD_BUCKETS } from './collector-payload';

const STATE_ROW = 1;

export type CollectorStateChange = Partial<Omit<CommunityCollectorState, 'id'>>;

export class CommunityCollectorRepository {
  constructor(private db: AsyncAppDatabase) {}

  async state(): Promise<CommunityCollectorState | null> {
    const row = await this.db
      .select()
      .from(communityCollector)
      .where(eq(communityCollector.id, STATE_ROW))
      .then(firstRow);
    return row ?? null;
  }

  async start(url: string, keyId: string, privateKey: string): Promise<CommunityCollectorState> {
    const fresh = {
      url,
      keyId,
      privateKey,
      lastCreated: 0,
      registeredAt: null,
      nextUploadAt: null,
      lastUploadAt: null,
      lastUploadStatus: null,
      statsEtag: null,
      statsBody: null,
      statsFetchedAt: null,
    };
    const [row] = await this.db
      .insert(communityCollector)
      .values({ id: STATE_ROW, ...fresh })
      .onConflictDoUpdate({ target: communityCollector.id, set: fresh })
      .returning();
    if (!row) throw new Error('The collector state was not saved');
    return row;
  }

  async update(keyId: string, change: CollectorStateChange): Promise<boolean> {
    const rows = await this.db
      .update(communityCollector)
      .set(change)
      .where(and(eq(communityCollector.id, STATE_ROW), eq(communityCollector.keyId, keyId)))
      .returning({ id: communityCollector.id });
    return rows.length > 0;
  }

  async forget(): Promise<void> {
    await this.db.delete(communityCollector).where(eq(communityCollector.id, STATE_ROW));
  }

  async statsEtag(): Promise<string | null> {
    const row = await this.db
      .select({ etag: communityCollector.statsEtag })
      .from(communityCollector)
      .where(eq(communityCollector.id, STATE_ROW))
      .then(firstRow);
    return row?.etag ?? null;
  }

  async statsBody(): Promise<{ etag: string | null; body: string | null } | null> {
    const row = await this.db
      .select({ etag: communityCollector.statsEtag, body: communityCollector.statsBody })
      .from(communityCollector)
      .where(eq(communityCollector.id, STATE_ROW))
      .then(firstRow);
    return row ?? null;
  }

  async publishedForUpload() {
    return this.db
      .select({
        bucketKey: communityStats.bucketKey,
        unit: communityStats.unit,
        nPublished: communityStats.nPublished,
        mean: communityStats.mean,
        schemaVersion: communityStats.schemaVersion,
      })
      .from(communityStats)
      .where(
        and(
          eq(communityStats.scope, LOCAL_SCOPE),
          eq(communityStats.schemaVersion, COMMUNITY_SCHEMA_VERSION)
        )
      )
      .orderBy(asc(communityStats.bucketKey))
      .limit(MAX_UPLOAD_BUCKETS);
  }

  async optedInOwners(): Promise<number> {
    const row = await this.db
      .select({ owners: count() })
      .from(userPreferences)
      .where(eq(userPreferences.communityStatsOptIn, true))
      .then(firstRow);
    return row?.owners ?? 0;
  }
}
