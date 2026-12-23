import {
  and,
  type Column,
  eq,
  getTableColumns,
  isNotNull,
  type SQL,
  type SQLWrapper,
  sql,
  type Table,
} from 'drizzle-orm';
import { jsonEquals, rawAll, typed } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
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

function rescaledAssignments(table: Table, from: number, to: number, except?: Column): SQL[] {
  return moneyColumns(table, except ? [except] : []).map(
    ([, column]) => sql`${sql.identifier(column.name)} = ${rescaledMoney(column, from, to)}`
  );
}

function updateStatement(table: Table, assignments: SQL[], where: SQL): SQL {
  return sql`update ${table} set ${sql.join(assignments, sql`, `)} where ${where}`;
}

function guarded(where: SQL, guard: SQL | undefined): SQL {
  return guard ? sql`${where} and ${guard}` : where;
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

function expensesStatement(userId: string, from: number, to: number, guard?: SQL): SQL {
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
  return sql`update ${expenses} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${guarded(sql`${expenses.id} = shares.ord`, guard)}`;
}

function premiumSharesStatement(owned: SQL, from: number, to: number, guard?: SQL): SQL {
  const shares = insuranceTermVehicles;
  const legs = sql`select ${shares.termId} as grp, ${shares.vehicleId} as ord, ${shares.premiumAmount} as part,
    cast(sum(${shares.premiumAmount}) over (partition by ${shares.termId}) as bigint) as total
    from ${shares} where ${shares.premiumAmount} is not null and ${owned}`;
  const assignments = [
    sql`${sql.identifier(shares.premiumAmount.name)} = shares.amount`,
    ...rescaledAssignments(shares, from, to, shares.premiumAmount),
  ];
  return sql`update ${shares} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${guarded(sql`${shares.termId} = shares.grp and ${shares.vehicleId} = shares.ord`, guard)}`;
}

export function rescaleStatements(userId: string, from: number, to: number, guard?: SQL): SQL[] {
  const ownedVehicles = sql`select ${vehicles.id} from ${vehicles} where ${vehicles.userId} = ${userId}`;
  const ownedPolicies = sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${insurancePolicies.userId} = ${userId}`;
  const ownedTerms = sql`select ${insuranceTerms.id} from ${insuranceTerms} where ${insuranceTerms.policyId} in (${ownedPolicies})`;
  const plain: [Table, SQL][] = [
    [vehicles, sql`${vehicles.userId} = ${userId}`],
    [vehicleFinancing, sql`${vehicleFinancing.vehicleId} in (${ownedVehicles})`],
    [insuranceTerms, sql`${insuranceTerms.policyId} in (${ownedPolicies})`],
    [insuranceClaims, sql`${insuranceClaims.policyId} in (${ownedPolicies})`],
    [insuranceCoverages, sql`${insuranceCoverages.termId} in (${ownedTerms})`],
    [insuranceTermDiscounts, sql`${insuranceTermDiscounts.termId} in (${ownedTerms})`],
  ];
  return [
    ...plain.map(([table, owned]) =>
      updateStatement(table, rescaledAssignments(table, from, to), guarded(owned, guard))
    ),
    expensesStatement(userId, from, to, guard),
    premiumSharesStatement(
      sql`${insuranceTermVehicles.termId} in (${ownedTerms})`,
      from,
      to,
      guard
    ),
  ];
}

export type ReminderSplit = {
  id: string;
  expenseAmount: number | null;
  expenseSplitConfig: unknown;
};

export function readReminderSplits(db: AppHandle, userId: string): Promise<ReminderSplit[]> {
  return db
    .select({
      id: reminders.id,
      expenseAmount: reminders.expenseAmount,
      expenseSplitConfig: reminders.expenseSplitConfig,
    })
    .from(reminders)
    .where(and(eq(reminders.userId, userId), isNotNull(reminders.expenseSplitConfig)));
}

export function remindersStatement(
  userId: string,
  splits: ReminderSplit[],
  from: number,
  to: number,
  guard?: SQL
): SQL {
  const rescaled =
    rescaleMoneyTables({ reminders: splits }, from, to, { reminders }).reminders ?? [];
  const changed = rescaled.filter(
    (row, i) => row.expenseSplitConfig !== splits[i]?.expenseSplitConfig
  );
  const config = (value: unknown) =>
    typed(sql`${sql.param(value, reminders.expenseSplitConfig)}`, reminders.expenseSplitConfig);
  const splitConfig = changed.length
    ? [
        sql`${sql.identifier(reminders.expenseSplitConfig.name)} = case ${reminders.id} ${sql.join(
          changed.map((row) => sql`when ${String(row.id)} then ${config(row.expenseSplitConfig)}`),
          sql` `
        )} else ${reminders.expenseSplitConfig} end`,
      ]
    : [];
  return updateStatement(
    reminders,
    [...rescaledAssignments(reminders, from, to), ...splitConfig],
    guarded(sql`${reminders.userId} = ${userId}`, guard)
  );
}

export function reminderSplitsUnchanged(userId: string, splits: ReminderSplit[]): SQL {
  const owned = sql`${reminders.userId} = ${userId} and ${reminders.expenseSplitConfig} is not null`;
  const sameRows = splits.map(
    (split) =>
      sql`exists (select 1 from ${reminders} where ${owned} and ${reminders.id} = ${split.id} and ${reminders.expenseAmount} is not distinct from ${split.expenseAmount} and ${jsonEquals(reminders.expenseSplitConfig, JSON.stringify(split.expenseSplitConfig))})`
  );
  return sql.join(
    [sql`(select count(*) from ${reminders} where ${owned}) = ${splits.length}`, ...sameRows],
    sql` and `
  );
}

export async function rescaleOwnedMoney(
  tx: AppHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  for (const statement of rescaleStatements(userId, from, to)) await rawAll(tx, statement);
  const splits = await readReminderSplits(tx, userId);
  await rawAll(tx, remindersStatement(userId, splits, from, to));
}
