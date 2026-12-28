import { and, eq, inArray, type SQL, sql, type Table } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  insertSelectFields,
  jsonAddMissingEntries,
  jsonMergePatch,
  rawAll,
} from '../../db/dialect';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  heldAccountCurrency,
  lockAccountMoney,
  lockPreferencesRow,
  lockRows,
  ownerCurrency,
  rowLock,
} from '../../db/row-locks';
import type { NewUserPreferences, SyncState, UserPreferences } from '../../db/schema';
import { syncState, userPreferences, userProviders, users } from '../../db/schema';
import { ConflictError, DatabaseError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES } from '../../types';
import { minorUnitScale } from '../../utils/money';
import { rescaleOwnedMoney } from './currency-rescale';

export const DEFAULT_CURRENCY = 'USD';

class MissingSettingsRow extends Error {}

function currencyChanged(): ConflictError {
  return new ConflictError('The currency changed while this was being saved. Reload and try again');
}

export function ownerCurrencyIs(ownerId: string, currency: string): SQL {
  return sql`${ownerCurrency(ownerId, DEFAULT_CURRENCY)} = ${currency}`;
}

export async function insertIfCurrency<R>(
  db: AppHandle,
  table: Table,
  data: Record<string, unknown>,
  ownerId: string,
  currency: string
): Promise<R | null> {
  const rows = (await db
    .insert(table as never)
    .select(
      (qb) =>
        qb
          .select(insertSelectFields(table, data))
          .from(users)
          .where(and(eq(users.id, ownerId), ownerCurrencyIs(ownerId, currency))) as never
    )
    .returning()) as R[];
  return rows[0] ?? null;
}

const JSON_FIELD_COLUMNS = {
  storageConfig: 'storage_config',
  backupConfig: 'backup_config',
  providerDefaults: 'provider_defaults',
} as const;

type MissingEntries = { parent: string; entries: Record<string, Record<string, unknown>> };

export function mergedJsonField(
  column: keyof typeof JSON_FIELD_COLUMNS,
  patch: Record<string, unknown>,
  addMissing?: MissingEntries
): SQL {
  // Column names come from a closed map; never interpolate user input into SQL.
  const sqlColumn = sql.raw(JSON_FIELD_COLUMNS[column]);
  const base = addMissing
    ? jsonAddMissingEntries(sqlColumn, addMissing.parent, addMissing.entries)
    : sqlColumn;
  return jsonMergePatch(base, patch);
}

export type PreferencesSet = { [K in keyof NewUserPreferences]?: NewUserPreferences[K] | SQL };

export class PreferencesRepository {
  constructor(private db: AppDb) {}

  async getByUserId(userId: string): Promise<UserPreferences | null> {
    try {
      const result = await this.db
        .select()
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      return result[0] || null;
    } catch (error) {
      throw new DatabaseError('Failed to read user preferences', error);
    }
  }

  async language(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ language: userPreferences.language })
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .limit(1);
    return row?.language ?? null;
  }

  async moneyScale(userId: string): Promise<number> {
    const prefs = await this.getByUserId(userId);
    return minorUnitScale(prefs?.currencyUnit ?? DEFAULT_CURRENCY);
  }

  async lockedMoneyScale(userId: string, rowRequired = false): Promise<number> {
    const currency = await heldAccountCurrency(this.db, userId);
    if (currency === undefined && rowRequired) throw new MissingSettingsRow();
    return minorUnitScale(currency ?? DEFAULT_CURRENCY);
  }

  async writeAtScale<T>(userId: string, scale: number, write: () => Promise<T>): Promise<T> {
    try {
      return await this.writeWhileRowHeld(userId, scale, write);
    } catch (error) {
      if (!(error instanceof MissingSettingsRow)) throw error;
    }
    await this.getOrCreate(userId);
    try {
      return await this.writeWhileRowHeld(userId, scale, write);
    } catch (error) {
      throw error instanceof MissingSettingsRow ? currencyChanged() : error;
    }
  }

  private writeWhileRowHeld<T>(userId: string, scale: number, write: () => Promise<T>): Promise<T> {
    return this.db.transaction(async () => {
      if ((await this.lockedMoneyScale(userId, true)) !== scale) throw currencyChanged();
      return write();
    });
  }

  writeAtCurrentScale<T>(
    userId: string,
    write: (scale: number) => Promise<T>
  ): Promise<{ result: T; scale: number }> {
    return this.db.transaction(async () => {
      const scale = await this.lockedMoneyScale(userId);
      return { result: await write(scale), scale };
    });
  }

  async currencies(userIds: Iterable<string>): Promise<(userId: string) => string> {
    const ids = [...new Set(userIds)];
    const rows = ids.length
      ? await this.db
          .select({ userId: userPreferences.userId, currency: userPreferences.currencyUnit })
          .from(userPreferences)
          .where(inArray(userPreferences.userId, ids))
      : [];
    const currencies = new Map(rows.map((row) => [row.userId, row.currency]));
    return (userId) => currencies.get(userId) ?? DEFAULT_CURRENCY;
  }

  async moneyScales(userIds: Iterable<string>): Promise<(userId: string) => number> {
    const currencyOf = await this.currencies(userIds);
    return (userId) => minorUnitScale(currencyOf(userId));
  }

  async getOrCreate(userId: string): Promise<UserPreferences> {
    const existing = await this.getByUserId(userId);
    if (existing) return existing;

    try {
      const newPrefs: NewUserPreferences = {
        userId,
        unitPreferences: DEFAULT_UNIT_PREFERENCES,
        currencyUnit: DEFAULT_CURRENCY,
        autoBackupEnabled: false,
        backupFrequency: 'weekly',
        syncOnInactivity: true,
        syncInactivityMinutes: 5,
      };
      const inserted = await this.db
        .insert(userPreferences)
        .values(newPrefs)
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) return inserted[0];

      const concurrent = await this.getByUserId(userId);
      if (concurrent) return concurrent;
      throw new DatabaseError('User preferences row vanished after an upsert');
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to create user preferences', error);
    }
  }

  async update(userId: string, updates: Partial<NewUserPreferences>): Promise<UserPreferences> {
    try {
      const result = await this.db
        .update(userPreferences)
        .set({
          ...updates,
          updatedAt: new Date(),
        })
        .where(eq(userPreferences.userId, userId))
        .returning();
      return result[0];
    } catch (error) {
      throw new DatabaseError('Failed to update user preferences', error);
    }
  }

  // One UPDATE statement: a read-modify-write here would lose concurrent patches.
  async mergeJsonField(
    userId: string,
    column: keyof typeof JSON_FIELD_COLUMNS,
    patch: Record<string, unknown>,
    addMissing?: MissingEntries
  ): Promise<UserPreferences | null> {
    try {
      const result = await this.db
        .update(userPreferences)
        .set({
          [column]: mergedJsonField(column, patch, addMissing),
          updatedAt: new Date(),
        })
        .where(eq(userPreferences.userId, userId))
        .returning();
      return result[0] ?? null;
    } catch (error) {
      throw new DatabaseError('Failed to merge user preferences JSON field', error);
    }
  }

  async liveBackupProviders(
    userId: string,
    providers: Record<string, Record<string, unknown>>
  ): Promise<Record<string, Record<string, unknown>>> {
    const ids = Object.keys(providers);
    if (ids.length === 0) return {};
    const named = and(eq(userProviders.userId, userId), inArray(userProviders.id, ids));
    await lockRows(this.db, 'key share', [sql`select 1 from ${userProviders} where ${named}`]);
    const rows = await this.db.select({ id: userProviders.id }).from(userProviders).where(named);
    const live = new Set(rows.map((row) => row.id));
    return Object.fromEntries(Object.entries(providers).filter(([id]) => live.has(id)));
  }

  mergeLiveBackupProviders(
    userId: string,
    providers: Record<string, Record<string, unknown>>,
    defaultsIfMissing?: Record<string, unknown>
  ): Promise<UserPreferences | null> {
    return this.db.transaction(async () => {
      if (Object.keys(providers).length === 0) return null;
      await lockPreferencesRow(this.db, userId, 'no key update');
      const kept = await this.liveBackupProviders(userId, providers);
      if (Object.keys(kept).length === 0) return null;
      const addMissing = defaultsIfMissing && {
        parent: 'providers',
        entries: Object.fromEntries(Object.keys(kept).map((id) => [id, defaultsIfMissing])),
      };
      return this.mergeJsonField(userId, 'backupConfig', { providers: kept }, addMissing);
    });
  }
}

export type PatchBeforeWrite = () => Promise<PreferencesSet>;

export type LockedPreferencesCheck = (locked: UserPreferences) => Promise<PatchBeforeWrite>;

const NO_LOCKED_PATCH: LockedPreferencesCheck = async () => async () => ({});

const VANISHED_DURING_CURRENCY_CHANGE = 'User preferences row vanished during a currency change';

export function updatePreferencesWithCurrency(
  db: AppDb,
  userId: string,
  updates: Partial<NewUserPreferences> & { currencyUnit: string },
  checkLocked: LockedPreferencesCheck = NO_LOCKED_PATCH
): Promise<UserPreferences> {
  return db.transaction(async (tx) => {
    await lockAccountMoney(tx, userId);
    const [row] = await rawAll<Record<string, unknown>>(
      tx,
      sql`select ${aliasedColumns(userPreferences, 'p')} from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock('update')}`
    );
    if (!row) throw new DatabaseError(VANISHED_DURING_CURRENCY_CHANGE);
    const locked = decodeAliased<UserPreferences>(userPreferences, row, 'p');
    const from = minorUnitScale(locked.currencyUnit);
    const to = minorUnitScale(updates.currencyUnit);
    const patchBeforeWrite = await checkLocked(locked);
    if (from !== to) await rescaleOwnedMoney(tx, userId, from, to);
    const patch = await patchBeforeWrite();
    const [updated] = await tx
      .update(userPreferences)
      .set({ ...patch, ...updates, updatedAt: new Date() })
      .where(eq(userPreferences.userId, userId))
      .returning();
    if (!updated) throw new DatabaseError(VANISHED_DURING_CURRENCY_CHANGE);
    return updated;
  });
}

export class SyncStateRepository {
  constructor(private db: AppDb) {}

  async getOrCreate(userId: string): Promise<SyncState> {
    try {
      const existing = await this.read(userId);
      if (existing) return existing;

      const inserted = await this.db
        .insert(syncState)
        .values({
          userId,
          lastSyncDate: null,
          lastDataChangeDate: null,
          lastBackupDate: null,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) return inserted[0];

      const concurrent = await this.read(userId);
      if (concurrent) return concurrent;
      throw new DatabaseError('Sync state row vanished after an upsert');
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to get or create sync state', error);
    }
  }

  private async read(userId: string): Promise<SyncState | null> {
    const rows = await this.db
      .select()
      .from(syncState)
      .where(eq(syncState.userId, userId))
      .limit(1);
    return rows[0] ?? null;
  }

  async markDataChanged(userId: string): Promise<void> {
    const now = new Date();
    try {
      await this.db
        .insert(syncState)
        .values({ userId, lastSyncDate: null, lastDataChangeDate: now, lastBackupDate: null })
        .onConflictDoUpdate({ target: syncState.userId, set: { lastDataChangeDate: now } });
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to mark data changed', error);
    }
  }

  async hasChangesSinceLastSync(userId: string): Promise<boolean> {
    try {
      const row = await this.getOrCreate(userId);
      if (!row.lastDataChangeDate) return false;
      if (!row.lastSyncDate) return true;
      return row.lastDataChangeDate > row.lastSyncDate;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to check sync changes', error);
    }
  }

  // syncedAt must be the snapshot time: a mid-run change stamped as synced would be dropped from every future backup.
  async updateSyncDate(userId: string, syncedAt: Date = new Date()): Promise<void> {
    try {
      await this.getOrCreate(userId);
      await this.db
        .update(syncState)
        .set({ lastSyncDate: syncedAt })
        .where(eq(syncState.userId, userId));
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to update sync date', error);
    }
  }

  async updateBackupDate(userId: string): Promise<void> {
    try {
      await this.getOrCreate(userId);
      await this.db
        .update(syncState)
        .set({ lastBackupDate: new Date() })
        .where(eq(syncState.userId, userId));
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('Failed to update backup date', error);
    }
  }
}
