import { eq, getTableColumns, sql } from 'drizzle-orm';
import { CONFIG } from '../../config';
import type { AsyncHandle } from '../../db/async-sqlite';
import { insertSelect, rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import { auditEvents, serverSettings } from '../../db/schema';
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

const SETTINGS_ROW = 1;

export type CommunityStatsMode = 'off' | 'local';

export interface ServerFeatures {
  communityStats: { mode: CommunityStatsMode; locked: boolean };
  demoGarage: { enabled: boolean; locked: boolean };
}

export type ServerFeatureChange = {
  communityStats?: CommunityStatsMode;
  demoGarage?: boolean;
};

let stored: { communityStatsMode: CommunityStatsMode | null; demoGarage: boolean | null } = {
  communityStatsMode: null,
  demoGarage: null,
};

function asMode(value: string | null | undefined): CommunityStatsMode | null {
  return value === 'off' || value === 'local' ? value : null;
}

export async function loadServerFeatures(db: AsyncHandle): Promise<void> {
  const row = await db
    .select({
      communityStatsMode: serverSettings.communityStatsMode,
      demoGarage: serverSettings.demoGarage,
      privateNetworkAllowlist: serverSettings.privateNetworkAllowlist,
    })
    .from(serverSettings)
    .where(eq(serverSettings.id, SETTINGS_ROW))
    .then(firstRow);
  stored = {
    communityStatsMode: asMode(row?.communityStatsMode),
    demoGarage: row?.demoGarage ?? null,
  };
  const allowlist = row?.privateNetworkAllowlist;
  useStoredPrivateAllowlist(typeof allowlist === 'string' ? allowlist.split(',') : null);
}

export function forgetServerFeaturesForTests(): void {
  stored = { communityStatsMode: null, demoGarage: null };
  useStoredPrivateAllowlist(null);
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

export function serverFeatures(): ServerFeatures {
  return {
    communityStats: { mode: communityStatsMode(), locked: CONFIG.communityStats.modeLocked },
    demoGarage: { enabled: demoGarageEnabled(), locked: CONFIG.demo.locked },
  };
}

export async function saveServerFeatures(
  db: AsyncHandle,
  change: ServerFeatureChange,
  actorId: string
): Promise<ServerFeatureChange> {
  if (change.communityStats !== undefined && CONFIG.communityStats.modeLocked) {
    throw new ConflictError('Community stats are set by COMMUNITY_STATS on the server');
  }
  if (change.demoGarage !== undefined && CONFIG.demo.locked) {
    throw new ConflictError('The demo garage is set by DEMO_MODE on the server');
  }
  return oneAtATime(async () => {
    const applied: ServerFeatureChange = {};
    if (change.communityStats !== undefined && change.communityStats !== communityStatsMode()) {
      applied.communityStats = change.communityStats;
    }
    if (change.demoGarage !== undefined && change.demoGarage !== demoGarageEnabled()) {
      applied.demoGarage = change.demoGarage;
    }
    if (Object.keys(applied).length === 0) return applied;
    await writeSettingsWithAudit(
      db,
      {
        ...(applied.communityStats !== undefined && {
          communityStatsMode: applied.communityStats,
        }),
        ...(applied.demoGarage !== undefined && { demoGarage: applied.demoGarage }),
      },
      {
        action: 'server.features_changed',
        actorUserId: actorId,
        targetType: 'server',
        targetId: null,
        details: applied,
      }
    );
    rememberServerFeatures(applied);
    return applied;
  });
}

function rememberServerFeatures(applied: ServerFeatureChange): void {
  if (applied.communityStats !== undefined) stored.communityStatsMode = applied.communityStats;
  if (applied.demoGarage !== undefined) stored.demoGarage = applied.demoGarage;
}
