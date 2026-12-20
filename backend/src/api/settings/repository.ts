import {
  and,
  type Column,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from 'drizzle-orm';
import type { AsyncAppDatabase, AsyncHandle } from '../../db/async-sqlite';
import {
  insertSelectFields,
  jsonAddMissingEntries,
  jsonMergePatch,
  rawAll,
} from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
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
import { UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import { MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../sync/backup';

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

const sqlInt = (value: number): SQL => sql.raw(String(Math.trunc(value)));

function rescaledMoney(value: SQLWrapper, from: number, to: number): SQL {
  const [twiceTo, half, twiceFrom] = [sqlInt(2 * to), sqlInt(from), sqlInt(2 * from)];
  return sql`case when ${value} < 0 then -((-(${value}) * ${twiceTo} + ${half}) / ${twiceFrom}) else (${value} * ${twiceTo} + ${half}) / ${twiceFrom} end`;
}

function moneyColumns(table: Table, except: Column[] = []): [string, Column][] {
  return Object.entries(getTableColumns(table)).filter(
    ([name, column]) => MONEY_CENTS_FIELDS.has(name) && !except.includes(column)
  );
}

function rescaledSet(table: Table, from: number, to: number): Record<string, SQL> {
  return Object.fromEntries(
    moneyColumns(table).map(([name, column]) => [name, rescaledMoney(column, from, to)])
  );
}

function rescaledAssignments(table: Table, from: number, to: number, except: Column): SQL[] {
  return moneyColumns(table, [except]).map(
    ([, column]) => sql`${sql.identifier(column.name)} = ${rescaledMoney(column, from, to)}`
  );
}

function sharesOfTotal(source: SQL, from: number, to: number): SQL {
  const [scaleTo, scaleFrom] = [sqlInt(to), sqlInt(from)];
  const floored = sql`(part * ${scaleTo} - remainder) / ${scaleFrom}`;
  const top = sql`case when share_rank <= ${rescaledMoney(sql`total`, from, to)} - floored_sum then 1 else 0 end`;
  return sql`select grp, ord, case when total is null then ${rescaledMoney(sql`part`, from, to)} else floored + ${top} end as amount
    from (select grp, ord, part, total, ${floored} as floored,
      row_number() over (partition by grp order by remainder desc, ord) as share_rank,
      cast(sum(${floored}) over (partition by grp) as bigint) as floored_sum
      from (select grp, ord, part, total, ((part * ${scaleTo}) % ${scaleFrom} + ${scaleFrom}) % ${scaleFrom} as remainder
        from (${source}) as source) as remainders) as shares`;
}

async function rescaleExpenses(tx: AsyncHandle, userId: string, from: number, to: number) {
  const now = Math.floor(Date.now() / 1000);
  const step = sqlInt(UPDATED_AT_STEP_MS / 1000);
  const bumped = sql`${expenses.updatedAt} + ${step}`;
  const legs = sql`select ${expenses.groupId} as grp, ${expenses.id} as ord, ${expenses.expenseAmount} as part,
    case when ${expenses.groupId} is null then null else max(${expenses.groupTotal}) over (partition by ${expenses.groupId}) end as total
    from ${expenses} where ${expenses.userId} = ${userId}`;
  const assignments = [
    sql`${sql.identifier(expenses.expenseAmount.name)} = shares.amount`,
    ...rescaledAssignments(expenses, from, to, expenses.expenseAmount),
    sql`${sql.identifier(expenses.updatedAt.name)} = case when ${bumped} > ${sqlInt(now)} then ${bumped} else ${sqlInt(now)} end`,
  ];
  await rawAll(
    tx,
    sql`update ${expenses} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${expenses.id} = shares.ord`
  );
}

async function rescalePremiumShares(tx: AsyncHandle, owned: SQL, from: number, to: number) {
  const shares = insuranceTermVehicles;
  const legs = sql`select ${shares.termId} as grp, ${shares.vehicleId} as ord, ${shares.premiumAmount} as part,
    cast(sum(${shares.premiumAmount}) over (partition by ${shares.termId}) as bigint) as total
    from ${shares} where ${shares.premiumAmount} is not null and ${owned}`;
  const assignments = [
    sql`${sql.identifier(shares.premiumAmount.name)} = shares.amount`,
    ...rescaledAssignments(shares, from, to, shares.premiumAmount),
  ];
  await rawAll(
    tx,
    sql`update ${shares} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${shares.termId} = shares.grp and ${shares.vehicleId} = shares.ord`
  );
}

async function rescaleReminders(tx: AsyncHandle, userId: string, from: number, to: number) {
  const owned = eq(reminders.userId, userId);
  const splits = await tx
    .select({
      id: reminders.id,
      expenseAmount: reminders.expenseAmount,
      expenseSplitConfig: reminders.expenseSplitConfig,
    })
    .from(reminders)
    .where(and(owned, isNotNull(reminders.expenseSplitConfig)));
  const rescaled =
    rescaleMoneyTables({ reminders: splits }, from, to, { reminders }).reminders ?? [];
  const changed = rescaled.filter(
    (row, i) => row.expenseSplitConfig !== splits[i]?.expenseSplitConfig
  );
  const config = (value: unknown) => {
    const param = sql.param(value, reminders.expenseSplitConfig);
    return ACTIVE_DIALECT === 'pg' ? sql`cast(${param} as jsonb)` : param;
  };
  const splitConfig = changed.length
    ? {
        expenseSplitConfig: sql`case ${reminders.id} ${sql.join(
          changed.map((row) => sql`when ${String(row.id)} then ${config(row.expenseSplitConfig)}`),
          sql` `
        )} else ${reminders.expenseSplitConfig} end`,
      }
    : {};
  await tx
    .update(reminders)
    .set({ ...rescaledSet(reminders, from, to), ...splitConfig })
    .where(owned);
}

async function rescaleOwnedMoney(
  tx: AsyncHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  const ownedVehicles = tx
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(eq(vehicles.userId, userId));
  const ownedPolicies = tx
    .select({ id: insurancePolicies.id })
    .from(insurancePolicies)
    .where(eq(insurancePolicies.userId, userId));
  const ownedTerms = tx
    .select({ id: insuranceTerms.id })
    .from(insuranceTerms)
    .where(inArray(insuranceTerms.policyId, ownedPolicies));
  const plain: [Table, SQL | undefined][] = [
    [vehicles, eq(vehicles.userId, userId)],
    [vehicleFinancing, inArray(vehicleFinancing.vehicleId, ownedVehicles)],
    [insuranceTerms, inArray(insuranceTerms.policyId, ownedPolicies)],
    [insuranceClaims, inArray(insuranceClaims.policyId, ownedPolicies)],
    [insuranceCoverages, inArray(insuranceCoverages.termId, ownedTerms)],
    [insuranceTermDiscounts, inArray(insuranceTermDiscounts.termId, ownedTerms)],
  ];
  for (const [table, owned] of plain) {
    await tx
      .update(table)
      .set(rescaledSet(table, from, to))
      .where(owned);
  }
  await rescaleExpenses(tx, userId, from, to);
  await rescalePremiumShares(
    tx,
    inArray(insuranceTermVehicles.termId, ownedTerms) as SQL,
    from,
    to
  );
  await rescaleReminders(tx, userId, from, to);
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
