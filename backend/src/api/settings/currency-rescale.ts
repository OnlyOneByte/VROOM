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
import { rawAll, typed, typedParam } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockAll, lockTargets, rowLock } from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import { MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../sync/money-rescale';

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

function rescaleExpenses(userId: string, from: number, to: number): SQL {
  const now = typedParam(Math.floor(Date.now() / 1000), 'bigint');
  const step = sqlInt(UPDATED_AT_STEP_MS / 1000);
  const bumped = sql`${expenses.updatedAt} + ${step}`;
  const locked = sql`select ${expenses.groupId} as grp, ${expenses.id} as ord, ${expenses.expenseAmount} as part,
    ${expenses.groupTotal} as group_total
    from ${expenses} where ${expenses.userId} = ${userId}${rowLock('no key update')}`;
  const legs = sql`select grp, ord, part,
    case when grp is null then null else max(group_total) over (partition by grp) end as total
    from (${locked}) as locked`;
  const assignments = [
    sql`${sql.identifier(expenses.expenseAmount.name)} = shares.amount`,
    ...rescaledAssignments(expenses, from, to, expenses.expenseAmount),
    sql`${sql.identifier(expenses.updatedAt.name)} = case when ${bumped} > ${now} then ${bumped} else ${now} end`,
  ];
  return sql`update ${expenses} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${expenses.id} = shares.ord`;
}

function rescalePremiumShares(owned: SQL, from: number, to: number): SQL {
  const shares = insuranceTermVehicles;
  const locked = sql`select ${shares.termId} as grp, ${shares.vehicleId} as ord, ${shares.premiumAmount} as part
    from ${shares} where ${shares.premiumAmount} is not null and ${owned}${rowLock('no key update')}`;
  const legs = sql`select grp, ord, part, cast(sum(part) over (partition by grp) as bigint) as total
    from (${locked}) as locked`;
  const assignments = [
    sql`${sql.identifier(shares.premiumAmount.name)} = shares.amount`,
    ...rescaledAssignments(shares, from, to, shares.premiumAmount),
  ];
  return sql`update ${shares} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${shares.termId} = shares.grp and ${shares.vehicleId} = shares.ord`;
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

function ownedMoneyRows(tx: AppHandle, userId: string) {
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
  const plain: [Table, SQL][] = [
    [vehicles, eq(vehicles.userId, userId)],
    [vehicleFinancing, inArray(vehicleFinancing.vehicleId, ownedVehicles)],
    [insuranceTerms, inArray(insuranceTerms.policyId, ownedPolicies)],
    [insuranceClaims, inArray(insuranceClaims.policyId, ownedPolicies)],
    [insuranceCoverages, inArray(insuranceCoverages.termId, ownedTerms)],
    [insuranceTermDiscounts, inArray(insuranceTermDiscounts.termId, ownedTerms)],
  ];
  return {
    plain,
    expenses: eq(expenses.userId, userId),
    premiumShares: inArray(insuranceTermVehicles.termId, ownedTerms) as SQL,
  };
}

function moneyRowLocks(tx: AppHandle, userId: string): LockTarget[] {
  const owned = ownedMoneyRows(tx, userId);
  const rows = (table: Table, where: SQL | undefined) => sql`select 1 from ${table} where ${where}`;
  return lockTargets('no key update', [
    ...owned.plain.map(([table, where]) => rows(table, where)),
    rows(expenses, owned.expenses),
    rows(
      insuranceTermVehicles,
      and(isNotNull(insuranceTermVehicles.premiumAmount), owned.premiumShares)
    ),
  ]);
}

type StatementBuilder = () => SQL;

function moneyStatements(
  tx: AppHandle,
  userId: string,
  from: number,
  to: number
): StatementBuilder[] {
  const owned = ownedMoneyRows(tx, userId);
  const plain = owned.plain.map(
    ([table, where]): StatementBuilder =>
      () =>
        tx
          .update(table)
          .set(rescaledSet(table, from, to))
          .where(where)
          .getSQL()
  );
  return [
    ...plain,
    () => rescaleExpenses(userId, from, to),
    () => rescalePremiumShares(owned.premiumShares, from, to),
  ];
}

function moneyStatement(statements: readonly SQL[]): SQL {
  const steps = statements.map(
    (statement, step) => sql`${sql.identifier(`rescaled_${step}`)} as (${statement})`
  );
  return sql`with ${sql.join(steps, sql`, `)} select 1`;
}

async function rescaleMoneyColumns(tx: AppHandle, userId: string, from: number, to: number) {
  const statements = moneyStatements(tx, userId, from, to);
  if (!dbCapabilities().oneStatement) {
    for (const build of statements) await rawAll(tx, build());
    return;
  }
  await lockAll(tx, moneyRowLocks(tx, userId));
  await rawAll(tx, moneyStatement(statements.map((build) => build())));
}

export async function rescaleOwnedMoney(
  tx: AppHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  await rescaleMoneyColumns(tx, userId, from, to);
  await rescaleReminders(tx, userId, from, to);
}
