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
import { CONFIG } from '../../../../config';
import { rawAll, typed } from '../../../../db/dialect';
import type { AppDb, AppHandle } from '../../../../db/handle';
import { rowLock } from '../../../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  type NewUserPreferences,
  reminders,
  type UserPreferences,
  userPreferences,
  vehicleFinancing,
  vehicles,
} from '../../../../db/schema';
import { DatabaseError } from '../../../../errors';
import { minorUnitScale } from '../../../../utils/money';
import { communityStatsMode } from '../../../admin/server-features';
import { UPDATED_AT_STEP_MS } from '../../../expenses/updated-at';
import { MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../../../sync/money-rescale';

const DEFAULT_CURRENCY = 'USD';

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

async function rescaleExpenses(tx: AppHandle, userId: string, from: number, to: number) {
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

async function rescalePremiumShares(tx: AppHandle, owned: SQL, from: number, to: number) {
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

async function rescaleReminders(tx: AppHandle, userId: string, from: number, to: number) {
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
  const config = (value: unknown) =>
    typed(sql`${sql.param(value, reminders.expenseSplitConfig)}`, reminders.expenseSplitConfig);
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
  tx: AppHandle,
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

export const DEV_SHA = 'b5309a8f2d87d5f95882e90a082e488d98c60289';

export function devUpdatePreferencesWithCurrency(
  db: AppDb,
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

export function devSettingsResponse(prefs: UserPreferences) {
  return {
    success: true,
    data: {
      ...prefs,
      communityStatsMode: communityStatsMode(),
      communityStatsMinGroup: CONFIG.communityStats.minGroup,
      backupPhotosAvailable: CONFIG.backup.maxPhotoBytes > 0,
    },
    message: 'Settings updated successfully',
  };
}
