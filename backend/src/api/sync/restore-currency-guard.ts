import { type AnyColumn, sql } from 'drizzle-orm';
import { rawAll } from '../../db/dialect';
import type { AppHandle, AppTable } from '../../db/handle';
import { lockAccountMoney, lockAccountRowsForRestore } from '../../db/row-locks';
import { expenses, insurancePolicies, reminders, vehicles } from '../../db/schema';
import { ConflictError } from '../../errors';
import type { ParsedBackupData } from '../../types';
import { minorUnitScale } from '../../utils/money';
import { DEFAULT_CURRENCY } from '../settings/repository';

function currencyChanged(): ConflictError {
  return new ConflictError(
    'The currency changed while this backup was being read. Reload and try again.'
  );
}

function sameScale(stored: string | undefined, parsedWith: string | undefined): boolean {
  return (
    minorUnitScale(stored ?? DEFAULT_CURRENCY) === minorUnitScale(parsedWith ?? DEFAULT_CURRENCY)
  );
}

function noRowMergeCurrency(
  mode: string,
  parsedWithCurrency: string | undefined,
  data: ParsedBackupData
): string | undefined {
  const backupCurrency = data.userPreferences?.[0]?.currencyUnit;
  if (mode !== 'merge' || parsedWithCurrency !== undefined) return undefined;
  if (typeof backupCurrency !== 'string' || sameScale(backupCurrency, DEFAULT_CURRENCY)) {
    return undefined;
  }
  return backupCurrency;
}

const MONEY_ROOTS: [AppTable, AnyColumn][] = [
  [vehicles, vehicles.userId],
  [insurancePolicies, insurancePolicies.userId],
  [expenses, expenses.userId],
  [reminders, reminders.userId],
];

async function refuseOverHeldMoney(tx: AppHandle, userId: string): Promise<void> {
  const owned = MONEY_ROOTS.map(
    ([table, owner]) => sql`exists (select 1 from ${table} where ${owner} = ${userId})`
  );
  const [row] = await rawAll<{ held: number | string }>(
    tx,
    sql`select case when ${sql.join(owned, sql` or `)} then 1 else 0 end as held`
  );
  if (Number(row?.held) === 1) throw currencyChanged();
}

type CurrencyReader = () => Promise<string | undefined>;

interface RestorePlan {
  mode: string;
  parsedWithCurrency: string | undefined;
  data: ParsedBackupData;
}

interface LockedAccount {
  noRowCurrency: string | undefined;
  lockedPreferences: boolean;
}

export async function lockAndCheckCurrency(
  tx: AppHandle,
  userId: string,
  { mode, parsedWithCurrency, data }: RestorePlan,
  readCurrency: CurrencyReader
): Promise<LockedAccount> {
  if (mode !== 'preview') await lockAccountMoney(tx, userId);
  const lockedPreferences = await lockAccountRowsForRestore(tx, userId);
  if (!sameScale(await readCurrency(), parsedWithCurrency)) throw currencyChanged();
  const noRowCurrency = noRowMergeCurrency(mode, parsedWithCurrency, data);
  if (noRowCurrency) await refuseOverHeldMoney(tx, userId);
  return { noRowCurrency, lockedPreferences };
}

export async function refuseIfDefaultRowWon(
  noRowCurrency: string | undefined,
  insertedPreferences: number,
  readCurrency: CurrencyReader
): Promise<void> {
  if (!noRowCurrency || insertedPreferences > 0) return;
  if (!sameScale(await readCurrency(), noRowCurrency)) throw currencyChanged();
}
