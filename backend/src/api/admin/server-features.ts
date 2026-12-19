import { and, eq, getTableColumns, ne, sql } from 'drizzle-orm';
import { CONFIG } from '../../config';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelect, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import { auditEvents, serverSettings, userProviders } from '../../db/schema';
import { ConflictError, ValidationError } from '../../errors';
import { extractErrorMessage } from '../../utils/error-handling';
import {
  parsePrivateAllowlist,
  privateAllowlistLocked,
  privateAllowlistLockedBy,
  storedPrivateAllowlist,
  useStoredPrivateAllowlist,
} from '../../utils/outbound-url';
import { type AuditEntry, auditRow, recordAudit } from '../audit/audit-log';
import { checkCollectorTarget } from '../community/collector-payload';

const SETTINGS_ROW = 1;

export type CommunityStatsMode = 'off' | 'local';

export interface ServerFeatures {
  communityStats: { mode: CommunityStatsMode; locked: boolean };
  communityCollector: { enabled: boolean; url: string | null };
  demoGarage: { enabled: boolean; locked: boolean };
}

export type ServerFeatureChange = {
  communityStats?: CommunityStatsMode;
  communityCollector?: boolean;
  communityCollectorUrl?: string | null;
  demoGarage?: boolean;
};

interface StoredFeatures {
  communityStatsMode: CommunityStatsMode | null;
  communityCollectorEnabled: boolean;
  communityCollectorUrl: string | null;
  demoGarage: boolean | null;
}

const NOTHING_STORED: StoredFeatures = {
  communityStatsMode: null,
  communityCollectorEnabled: false,
  communityCollectorUrl: null,
  demoGarage: null,
};

let stored: StoredFeatures = { ...NOTHING_STORED };

function asMode(value: string | null | undefined): CommunityStatsMode | null {
  return value === 'off' || value === 'local' ? value : null;
}

export const DEFAULT_SERVER_AI_MONTHLY_CAP = 200;
export const MAX_SERVER_AI_MONTHLY_CAP = 100_000;

export interface ServerAi {
  llmProviderId: string | null;
  visionProviderId: string | null;
  monthlyCap: number;
}

export type ServerAiChange = Partial<{
  llmProviderId: string | null;
  visionProviderId: string | null;
  monthlyCap: number;
}>;

const NO_SERVER_AI: ServerAi = {
  llmProviderId: null,
  visionProviderId: null,
  monthlyCap: DEFAULT_SERVER_AI_MONTHLY_CAP,
};

let storedAi: ServerAi = { ...NO_SERVER_AI };

export async function loadServerFeatures(db: AsyncHandle): Promise<void> {
  const row = await db
    .select({
      communityStatsMode: serverSettings.communityStatsMode,
      demoGarage: serverSettings.demoGarage,
      privateNetworkAllowlist: serverSettings.privateNetworkAllowlist,
      communityCollectorEnabled: serverSettings.communityCollectorEnabled,
      communityCollectorUrl: serverSettings.communityCollectorUrl,
      aiLlmProviderId: serverSettings.aiLlmProviderId,
      aiVisionProviderId: serverSettings.aiVisionProviderId,
      aiMonthlyCap: serverSettings.aiMonthlyCap,
    })
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  stored = {
    communityStatsMode: asMode(row?.communityStatsMode),
    communityCollectorEnabled: row?.communityCollectorEnabled === true,
    communityCollectorUrl: row?.communityCollectorUrl ?? null,
    demoGarage: row?.demoGarage ?? null,
  };
  storedAi = {
    llmProviderId: row?.aiLlmProviderId ?? null,
    visionProviderId: row?.aiVisionProviderId ?? null,
    monthlyCap: row?.aiMonthlyCap ?? DEFAULT_SERVER_AI_MONTHLY_CAP,
  };
  const allowlist = row?.privateNetworkAllowlist;
  useStoredPrivateAllowlist(typeof allowlist === 'string' ? allowlist.split(',') : null);
}

export function forgetServerFeaturesForTests(): void {
  stored = { ...NOTHING_STORED };
  storedAi = { ...NO_SERVER_AI };
  useStoredPrivateAllowlist(null);
}

export function serverAi(): ServerAi & { allowed: boolean } {
  return { ...storedAi, allowed: CONFIG.serverAi.allowed };
}

export function serverAiProviderId(domain: 'llm' | 'vlm'): string | null {
  if (!CONFIG.serverAi.allowed) return null;
  return domain === 'llm' ? storedAi.llmProviderId : storedAi.visionProviderId;
}

async function assertOwnAiProvider(
  db: AsyncHandle,
  id: string | null | undefined,
  domain: 'llm' | 'vlm',
  actorId: string
): Promise<void> {
  if (!id) return;
  const row = await db
    .select({ id: userProviders.id })
    .from(userProviders)
    .where(
      and(
        eq(userProviders.id, id),
        eq(userProviders.userId, actorId),
        eq(userProviders.domain, domain),
        ne(userProviders.status, 'disabled')
      )
    )
    .then(firstRow);
  if (!row) throw new ValidationError('Pick one of your own AI providers');
}

function aiChanges(change: ServerAiChange): ServerAiChange {
  const applied: ServerAiChange = {};
  for (const key of ['llmProviderId', 'visionProviderId', 'monthlyCap'] as const) {
    if (change[key] !== undefined && change[key] !== storedAi[key]) {
      Object.assign(applied, { [key]: change[key] });
    }
  }
  return applied;
}

export async function saveServerAi(
  db: AsyncHandle,
  change: ServerAiChange,
  actorId: string
): Promise<ServerAiChange> {
  if (!CONFIG.serverAi.allowed) {
    throw new ConflictError('The server AI provider is turned off by SERVER_AI on the server');
  }
  await assertOwnAiProvider(db, change.llmProviderId, 'llm', actorId);
  await assertOwnAiProvider(db, change.visionProviderId, 'vlm', actorId);
  return oneAtATime(async () => {
    const applied = aiChanges(change);
    if (Object.keys(applied).length === 0) return applied;
    await writeSettingsWithAudit(
      db,
      {
        ...(applied.llmProviderId !== undefined && { aiLlmProviderId: applied.llmProviderId }),
        ...(applied.visionProviderId !== undefined && {
          aiVisionProviderId: applied.visionProviderId,
        }),
        ...(applied.monthlyCap !== undefined && { aiMonthlyCap: applied.monthlyCap }),
      },
      {
        action: 'server.ai_changed',
        actorUserId: actorId,
        targetType: 'server',
        targetId: null,
        details: {
          llm: applied.llmProviderId === undefined ? undefined : applied.llmProviderId !== null,
          vision:
            applied.visionProviderId === undefined ? undefined : applied.visionProviderId !== null,
          monthlyCap: applied.monthlyCap,
        },
      }
    );
    storedAi = { ...storedAi, ...applied };
    return applied;
  });
}

export interface PrivateNetworkView {
  locked: boolean;
  lockedBy: string | null;
  narrowed: boolean;
  entries?: readonly string[];
}

export function privateNetworkView(showEntries: boolean): PrivateNetworkView {
  const entries = storedPrivateAllowlist();
  const narrowed = !privateAllowlistLocked() && entries !== null;
  return {
    locked: privateAllowlistLocked(),
    lockedBy: privateAllowlistLockedBy(),
    narrowed,
    ...(showEntries && narrowed && entries && { entries }),
  };
}

function sameEntries(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((entry, i) => entry === b[i]);
}

export async function savePrivateAllowlist(
  db: AsyncHandle,
  entries: readonly string[] | null,
  actorId: string
): Promise<{ changed: boolean }> {
  const lockedBy = privateAllowlistLockedBy();
  if (lockedBy) {
    throw new ConflictError(`The private network list is set by ${lockedBy} on the server`);
  }
  if (entries !== null) {
    try {
      parsePrivateAllowlist(entries);
    } catch (error) {
      throw new ValidationError(extractErrorMessage(error));
    }
  }
  return oneAtATime(async () => {
    if (sameEntries(entries, storedPrivateAllowlist())) return { changed: false };
    await writeSettingsWithAudit(
      db,
      { privateNetworkAllowlist: entries === null ? null : entries.join(',') },
      {
        action: 'server.private_network_changed',
        actorUserId: actorId,
        targetType: 'server',
        targetId: null,
        details: { entryCount: entries?.length ?? 0, followsEnvironment: entries === null },
      }
    );
    useStoredPrivateAllowlist(entries);
    return { changed: true };
  });
}

let settingsWrites: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = settingsWrites.then(work, work);
  settingsWrites = next.catch(() => {});
  return next;
}

type SettingsChange = Partial<Omit<typeof serverSettings.$inferInsert, 'id'>>;

async function writeSettingsWithAudit(
  db: AsyncHandle,
  change: SettingsChange,
  audit: AuditEntry
): Promise<void> {
  const values: SettingsChange = { ...change, updatedAt: new Date(), updatedBy: audit.actorUserId };
  if (ACTIVE_DIALECT === 'pg') {
    const columns = getTableColumns(serverSettings);
    const updates = sql.join(
      Object.keys(values).map((key) => {
        const name = sql.identifier(columns[key as keyof typeof columns].name);
        return sql`${name} = excluded.${name}`;
      }),
      sql`, `
    );
    const saved = sql.identifier('saved_settings');
    const upsert = insertSelect(serverSettings, { ...values, id: SETTINGS_ROW }, sql``);
    const audited = insertSelect(auditEvents, auditRow(audit), sql`from ${saved}`);
    await rawAll(
      db,
      sql`with ${saved} as (${upsert} on conflict (id) do update set ${updates} returning 1) ${audited}`
    );
    return;
  }
  await db.transaction(async (tx) => {
    await tx
      .insert(serverSettings)
      .values({ ...values, id: SETTINGS_ROW })
      .onConflictDoUpdate({ target: serverSettings.id, set: values });
    await recordAudit(tx, audit);
  });
}

export function communityStatsMode(): CommunityStatsMode {
  if (CONFIG.communityStats.modeLocked) return CONFIG.communityStats.mode;
  return stored.communityStatsMode ?? CONFIG.communityStats.mode;
}

export function communityStatsJobEnabled(): boolean {
  return communityStatsMode() !== 'off' && CONFIG.env !== 'test';
}

export function demoGarageEnabled(): boolean {
  if (CONFIG.demo.locked) return CONFIG.demo.enabled;
  return stored.demoGarage ?? CONFIG.demo.enabled;
}

export function communityCollectorTarget(): string | null {
  if (communityStatsMode() !== 'local' || !stored.communityCollectorEnabled) return null;
  return stored.communityCollectorUrl;
}

export function serverFeatures(): ServerFeatures {
  return {
    communityStats: { mode: communityStatsMode(), locked: CONFIG.communityStats.modeLocked },
    communityCollector: {
      enabled: stored.communityCollectorEnabled,
      url: stored.communityCollectorUrl,
    },
    demoGarage: { enabled: demoGarageEnabled(), locked: CONFIG.demo.locked },
  };
}

async function normalizedCollectorChange(
  change: ServerFeatureChange,
  actorId: string
): Promise<ServerFeatureChange> {
  if (change.communityCollectorUrl === undefined || change.communityCollectorUrl === null) {
    return change;
  }
  return {
    ...change,
    communityCollectorUrl: await checkCollectorTarget(change.communityCollectorUrl, actorId),
  };
}

function assertCollectorReady(change: ServerFeatureChange): void {
  const enabled = change.communityCollector ?? stored.communityCollectorEnabled;
  if (!enabled) return;
  const url =
    change.communityCollectorUrl === undefined
      ? stored.communityCollectorUrl
      : change.communityCollectorUrl;
  if (!url) throw new ValidationError('Add the community collector address first');
  if (
    change.communityCollector === true &&
    (change.communityStats ?? communityStatsMode()) !== 'local'
  ) {
    throw new ValidationError('Turn on community stats before sharing them with a collector');
  }
}

function collectorChanges(change: ServerFeatureChange): ServerFeatureChange {
  const applied: ServerFeatureChange = {};
  if (
    change.communityCollector !== undefined &&
    change.communityCollector !== stored.communityCollectorEnabled
  ) {
    applied.communityCollector = change.communityCollector;
  }
  if (
    change.communityCollectorUrl !== undefined &&
    change.communityCollectorUrl !== stored.communityCollectorUrl
  ) {
    applied.communityCollectorUrl = change.communityCollectorUrl;
  }
  return applied;
}

export async function saveServerFeatures(
  db: AsyncHandle,
  requested: ServerFeatureChange,
  actorId: string
): Promise<ServerFeatureChange> {
  if (requested.communityStats !== undefined && CONFIG.communityStats.modeLocked) {
    throw new ConflictError('Community stats are set by COMMUNITY_STATS on the server');
  }
  if (requested.demoGarage !== undefined && CONFIG.demo.locked) {
    throw new ConflictError('The demo garage is set by DEMO_MODE on the server');
  }
  const change = await normalizedCollectorChange(requested, actorId);
  return oneAtATime(async () => {
    assertCollectorReady(change);
    const applied: ServerFeatureChange = collectorChanges(change);
    if (change.communityStats !== undefined && change.communityStats !== communityStatsMode()) {
      applied.communityStats = change.communityStats;
    }
    if (change.demoGarage !== undefined && change.demoGarage !== demoGarageEnabled()) {
      applied.demoGarage = change.demoGarage;
    }
    if (Object.keys(applied).length === 0) return applied;
    await writeSettingsWithAudit(db, settingsColumns(applied, actorId), {
      action: 'server.features_changed',
      actorUserId: actorId,
      targetType: 'server',
      targetId: null,
      details: {
        communityStats: applied.communityStats,
        demoGarage: applied.demoGarage,
        communityCollector: applied.communityCollector,
        communityCollectorUrlChanged: applied.communityCollectorUrl !== undefined || undefined,
      },
    });
    rememberServerFeatures(applied);
    return applied;
  });
}

function settingsColumns(applied: ServerFeatureChange, actorId: string): SettingsChange {
  return {
    ...(applied.communityStats !== undefined && { communityStatsMode: applied.communityStats }),
    ...(applied.demoGarage !== undefined && { demoGarage: applied.demoGarage }),
    ...(applied.communityCollector !== undefined && {
      communityCollectorEnabled: applied.communityCollector,
    }),
    ...(applied.communityCollectorUrl !== undefined && {
      communityCollectorUrl: applied.communityCollectorUrl,
      communityCollectorUrlBy: applied.communityCollectorUrl === null ? null : actorId,
    }),
  };
}

function rememberServerFeatures(applied: ServerFeatureChange): void {
  if (applied.communityStats !== undefined) stored.communityStatsMode = applied.communityStats;
  if (applied.demoGarage !== undefined) stored.demoGarage = applied.demoGarage;
  if (applied.communityCollector !== undefined) {
    stored.communityCollectorEnabled = applied.communityCollector;
  }
  if (applied.communityCollectorUrl !== undefined) {
    stored.communityCollectorUrl = applied.communityCollectorUrl;
  }
}
