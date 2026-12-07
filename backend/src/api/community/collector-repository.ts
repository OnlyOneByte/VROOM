import { and, asc, count, eq, isNull, lt, ne, or } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { firstRow } from '../../db/first-row';
import {
  type CommunityCollectorState,
  communityCollector,
  communityStats,
  serverSettings,
  userPreferences,
} from '../../db/schema';
import { COMMUNITY_SCHEMA_VERSION, LOCAL_SCOPE } from './aggregator';
import { MAX_UPLOAD_BUCKETS } from './collector-payload';

const STATE_ROW = 1;
const SETTINGS_ROW = 1;
const MAX_PENDING_LEAVES = 20;
const LEAVE_RETENTION_MS = 8 * 7 * 24 * 60 * 60 * 1000;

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

  async start(
    url: string,
    addedBy: string | null,
    keyId: string,
    privateKey: string
  ): Promise<CommunityCollectorState> {
    const fresh = {
      url,
      addedBy,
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
      registerFailures: 0,
    };
    const [row] = await this.db
      .insert(communityCollector)
      .values({ id: STATE_ROW, ...fresh })
      .onConflictDoUpdate({ target: communityCollector.id, set: fresh })
      .returning();
    if (!row) throw new Error('The collector state was not saved');
    return row;
  }

  update(keyId: string, change: CollectorStateChange): Promise<boolean> {
    return this.updateRow(STATE_ROW, keyId, change);
  }

  async updateRow(id: number, keyId: string, change: CollectorStateChange): Promise<boolean> {
    const rows = await this.db
      .update(communityCollector)
      .set(change)
      .where(and(eq(communityCollector.id, id), eq(communityCollector.keyId, keyId)))
      .returning({ id: communityCollector.id });
    return rows.length > 0;
  }

  async forget(): Promise<void> {
    await this.forgetRow(STATE_ROW);
  }

  async forgetRow(id: number): Promise<void> {
    await this.db.delete(communityCollector).where(eq(communityCollector.id, id));
  }

  async leaving(now: Date = new Date()): Promise<CommunityCollectorState[]> {
    const expired = new Date(now.getTime() - LEAVE_RETENTION_MS);
    await this.db
      .delete(communityCollector)
      .where(
        and(
          ne(communityCollector.id, STATE_ROW),
          or(isNull(communityCollector.queuedAt), lt(communityCollector.queuedAt, expired))
        )
      );
    return this.db
      .select()
      .from(communityCollector)
      .where(ne(communityCollector.id, STATE_ROW))
      .orderBy(asc(communityCollector.lastAttemptAt), asc(communityCollector.id))
      .limit(MAX_PENDING_LEAVES);
  }

  async attemptedLeave(id: number, at: Date): Promise<void> {
    await this.db
      .update(communityCollector)
      .set({ lastAttemptAt: at })
      .where(and(ne(communityCollector.id, STATE_ROW), eq(communityCollector.id, id)));
  }

  async settingsOwner(): Promise<string | null> {
    const row = await this.db
      .select({ owner: serverSettings.communityCollectorUrlBy })
      .from(serverSettings)
      .where(eq(serverSettings.id, SETTINGS_ROW))
      .then(firstRow);
    return row?.owner ?? null;
  }

  async queueLeave(state: CommunityCollectorState, now: Date = new Date()): Promise<void> {
    const rows = await this.db
      .select({ id: communityCollector.id, keyId: communityCollector.keyId })
      .from(communityCollector);
    if (!rows.some((row) => row.id !== STATE_ROW && row.keyId === state.keyId)) {
      const id = Math.max(STATE_ROW, ...rows.map((row) => row.id)) + 1;
      await this.db.insert(communityCollector).values({
        id,
        url: state.url,
        addedBy: state.addedBy,
        keyId: state.keyId,
        privateKey: state.privateKey,
        lastCreated: state.lastCreated,
        registeredAt: state.registeredAt,
        queuedAt: now,
        lastAttemptAt: now,
      });
    }
    await this.forget();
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
