import { and, eq, getTableColumns, inArray, type SQL, sql, type Table } from 'drizzle-orm';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import {
  insertSelectFields,
  jsonAddMissingEntries,
  jsonMergePatch,
  rawAll,
} from '../../db/dialect';
import { ownerCurrency, rowLock } from '../../db/row-locks';
import type { NewUserPreferences, SyncState, UserPreferences } from '../../db/schema';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  syncState,
  userPreferences,
  userProviders,
  users,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { ConflictError, DatabaseError } from '../../errors';
import { DEFAULT_UNIT_PREFERENCES } from '../../types';
import { minorUnitScale } from '../../utils/money';
import { nextUpdatedAt } from '../expenses/updated-at';
import { type BackupTables, MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../sync/backup';

export const DEFAULT_CURRENCY = 'USD';

export function ownerCurrencyIs(ownerId: string, currency: string): SQL {
  return sql`${ownerCurrency(ownerId, DEFAULT_CURRENCY)} = ${currency}`;
}

export async function insertIfCurrency<R>(
  db: AsyncHandle,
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

export class PreferencesRepository {
  constructor(private db: AsyncAppDatabase) {}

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

  async lockedMoneyScale(userId: string): Promise<number> {
    const [row] = await rawAll<{ currency: string }>(
      this.db,
      sql`select ${ownerCurrency(userId, DEFAULT_CURRENCY)} as currency`
    );
    return minorUnitScale(row?.currency ?? DEFAULT_CURRENCY);
  }

  writeAtScale<T>(userId: string, scale: number, write: () => Promise<T>): Promise<T> {
    return this.db.transaction(async () => {
      if ((await this.lockedMoneyScale(userId)) !== scale) {
        throw new ConflictError(
          'The currency changed while this was being saved. Reload and try again'
        );
      }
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
    addMissing?: { parent: string; entries: Record<string, Record<string, unknown>> }
  ): Promise<UserPreferences | null> {
    // Column names come from a closed map; never interpolate user input into SQL.
    const sqlColumn = sql.raw(JSON_FIELD_COLUMNS[column]);
    const base = addMissing
      ? jsonAddMissingEntries(sqlColumn, addMissing.parent, addMissing.entries)
      : sqlColumn;
    try {
      const result = await this.db
        .update(userPreferences)
        .set({
          [column]: jsonMergePatch(base, patch),
          updatedAt: new Date(),
        })
        .where(eq(userPreferences.userId, userId))
        .returning();
      return result[0] ?? null;
    } catch (error) {
      throw new DatabaseError('Failed to merge user preferences JSON field', error);
    }
  }

  mergeLiveBackupProviders(
    userId: string,
    providers: Record<string, Record<string, unknown>>,
    defaultsIfMissing?: Record<string, unknown>
  ): Promise<UserPreferences | null> {
    return this.db.transaction(async () => {
      const ids = Object.keys(providers);
      if (ids.length === 0) return null;
      const rows = await this.db
        .select({ id: userProviders.id })
        .from(userProviders)
        .where(and(eq(userProviders.userId, userId), inArray(userProviders.id, ids)));
      const live = new Set(rows.map((row) => row.id));
      const kept = Object.fromEntries(Object.entries(providers).filter(([id]) => live.has(id)));
      if (Object.keys(kept).length === 0) return null;
      const addMissing = defaultsIfMissing && {
        parent: 'providers',
        entries: Object.fromEntries(Object.keys(kept).map((id) => [id, defaultsIfMissing])),
      };
      return this.mergeJsonField(userId, 'backupConfig', { providers: kept }, addMissing);
    });
  }
}

const OWNED_MONEY_TABLES = {
  vehicles,
  expenses,
  financing: vehicleFinancing,
  insuranceTerms,
  insuranceClaims,
  insuranceTermVehicles,
  insuranceCoverages,
  insuranceTermDiscounts,
  reminders,
} as const;

const rowKey = (table: Table, row: Record<string, unknown>): SQL | undefined =>
  table === insuranceTermVehicles
    ? and(
        eq(insuranceTermVehicles.termId, String(row.termId)),
        eq(insuranceTermVehicles.vehicleId, String(row.vehicleId))
      )
    : eq((table as typeof expenses).id, String(row.id));

async function ownedMoneyRows(tx: AsyncHandle, userId: string): Promise<BackupTables> {
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const vehicleIds = ids(
    await tx.select({ id: vehicles.id }).from(vehicles).where(eq(vehicles.userId, userId))
  );
  const policyIds = ids(
    await tx
      .select({ id: insurancePolicies.id })
      .from(insurancePolicies)
      .where(eq(insurancePolicies.userId, userId))
  );
  const termIds = ids(
    await tx
      .select({ id: insuranceTerms.id })
      .from(insuranceTerms)
      .where(inArray(insuranceTerms.policyId, policyIds))
  );
  return {
    insuranceTermVehicles: await tx
      .select()
      .from(insuranceTermVehicles)
      .where(inArray(insuranceTermVehicles.termId, termIds)),
    insuranceCoverages: await tx
      .select()
      .from(insuranceCoverages)
      .where(inArray(insuranceCoverages.termId, termIds)),
    insuranceTermDiscounts: await tx
      .select()
      .from(insuranceTermDiscounts)
      .where(inArray(insuranceTermDiscounts.termId, termIds)),
    vehicles: await tx.select().from(vehicles).where(eq(vehicles.userId, userId)),
    expenses: await tx.select().from(expenses).where(eq(expenses.userId, userId)),
    financing: await tx
      .select()
      .from(vehicleFinancing)
      .where(inArray(vehicleFinancing.vehicleId, vehicleIds)),
    insuranceTerms: await tx
      .select()
      .from(insuranceTerms)
      .where(inArray(insuranceTerms.policyId, policyIds)),
    insuranceClaims: await tx
      .select()
      .from(insuranceClaims)
      .where(inArray(insuranceClaims.policyId, policyIds)),
    reminders: await tx.select().from(reminders).where(eq(reminders.userId, userId)),
  };
}

async function rescaleOwnedMoney(
  tx: AsyncHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  const rescaled = rescaleMoneyTables(
    await ownedMoneyRows(tx, userId),
    from,
    to,
    OWNED_MONEY_TABLES
  );
  for (const [key, table] of Object.entries(OWNED_MONEY_TABLES)) {
    const columns = Object.keys(getTableColumns(table)).filter(
      (name) => MONEY_CENTS_FIELDS.has(name) || name === 'expenseSplitConfig'
    );
    for (const row of rescaled[key] ?? []) {
      const stamp = row.updatedAt instanceof Date ? row.updatedAt : null;
      const set = {
        ...Object.fromEntries(columns.map((name) => [name, row[name]])),
        ...(table === expenses && { updatedAt: nextUpdatedAt([stamp]) }),
      };
      await tx.update(table).set(set).where(rowKey(table, row));
    }
  }
}

export function updatePreferencesWithCurrency(
  db: AsyncAppDatabase,
  userId: string,
  updates: Partial<NewUserPreferences> & { currencyUnit: string }
): Promise<UserPreferences> {
  return db.transaction(async (tx) => {
    const [current] = await rawAll<{ currency: string }>(
      tx,
      sql`select ${userPreferences.currencyUnit} as currency from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock('update')}`
    );
    const from = minorUnitScale(current?.currency ?? DEFAULT_CURRENCY);
    const to = minorUnitScale(updates.currencyUnit);
    if (from !== to) await rescaleOwnedMoney(tx, userId, from, to);
    const [updated] = await tx
      .update(userPreferences)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(userPreferences.userId, userId))
      .returning();
    if (!updated) throw new DatabaseError('User preferences row vanished during a currency change');
    return updated;
  });
}

export class SyncStateRepository {
  constructor(private db: AsyncAppDatabase) {}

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
