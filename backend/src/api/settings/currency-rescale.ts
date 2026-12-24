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
import type { AppHandle } from '../../db/handle';
import { type LockTarget, lockTargets } from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  userPreferences,
  users,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { MAX_BIND_PARAMS } from '../../utils/chunk';
import { UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import { MONEY_CENTS_FIELDS, rescaleMoneyTables } from '../sync/money-rescale';

export type SplitReminder = {
  id: string;
  expenseAmount: number | null;
  expenseSplitConfig: unknown;
};

export interface SeenMoney {
  currency: string;
  splits: SplitReminder[];
}

const BIND_PARAMS_PER_SPLIT = 5;
const BIND_PARAMS_FOR_THE_REST = 1000;

export const MAX_GUARDED_SPLITS = Math.floor(
  (MAX_BIND_PARAMS - BIND_PARAMS_FOR_THE_REST) / BIND_PARAMS_PER_SPLIT
);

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

const guarded = (condition: SQL, guard: SQL | undefined): SQL =>
  guard ? sql`${condition} and ${guard}` : condition;

function rescaleExpenses(userId: string, from: number, to: number, guard?: SQL): SQL {
  const now = typedParam(Math.floor(Date.now() / 1000), 'bigint');
  const step = sqlInt(UPDATED_AT_STEP_MS / 1000);
  const bumped = sql`${expenses.updatedAt} + ${step}`;
  const legs = sql`select ${expenses.groupId} as grp, ${expenses.id} as ord, ${expenses.expenseAmount} as part,
    case when ${expenses.groupId} is null then null else max(${expenses.groupTotal}) over (partition by ${expenses.groupId}) end as total
    from ${expenses} where ${expenses.userId} = ${userId}`;
  const assignments = [
    sql`${sql.identifier(expenses.expenseAmount.name)} = shares.amount`,
    ...rescaledAssignments(expenses, from, to, expenses.expenseAmount),
    sql`${sql.identifier(expenses.updatedAt.name)} = case when ${bumped} > ${now} then ${bumped} else ${now} end`,
  ];
  return sql`update ${expenses} set ${sql.join(assignments, sql`, `)} from (${sharesOfTotal(legs, from, to)}) as shares where ${guarded(sql`${expenses.id} = shares.ord`, guard)}`;
}

function rescalePremiumShares(owned: SQL, from: number, to: number, guard?: SQL): SQL {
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

const splitConfig = (value: unknown): SQL =>
  typed(sql`${sql.param(value, reminders.expenseSplitConfig)}`, reminders.expenseSplitConfig);

function rescaleReminders(
  db: AppHandle,
  owned: SQL,
  splits: SplitReminder[],
  from: number,
  to: number,
  guard?: SQL
): SQL {
  const rescaled =
    rescaleMoneyTables({ reminders: splits }, from, to, { reminders }).reminders ?? [];
  const changed = rescaled.filter(
    (row, i) => row.expenseSplitConfig !== splits[i]?.expenseSplitConfig
  );
  const config = changed.length
    ? {
        expenseSplitConfig: sql`case ${reminders.id} ${sql.join(
          changed.map(
            (row) => sql`when ${String(row.id)} then ${splitConfig(row.expenseSplitConfig)}`
          ),
          sql` `
        )} else ${reminders.expenseSplitConfig} end`,
      }
    : {};
  return db
    .update(reminders)
    .set({ ...rescaledSet(reminders, from, to), ...config })
    .where(and(owned, guard))
    .getSQL();
}

function ownedMoneyRows(db: AppHandle, userId: string) {
  const ownedVehicles = db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(eq(vehicles.userId, userId));
  const ownedPolicies = db
    .select({ id: insurancePolicies.id })
    .from(insurancePolicies)
    .where(eq(insurancePolicies.userId, userId));
  const ownedTerms = db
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
    termVehicles: inArray(insuranceTermVehicles.termId, ownedTerms),
    reminders: eq(reminders.userId, userId),
  };
}

export function rescaleStatements(
  db: AppHandle,
  userId: string,
  splits: SplitReminder[],
  from: number,
  to: number,
  guard?: SQL
): SQL[] {
  const owned = ownedMoneyRows(db, userId);
  return [
    ...owned.plain.map(([table, rows]) =>
      db
        .update(table)
        .set(rescaledSet(table, from, to))
        .where(and(rows, guard))
        .getSQL()
    ),
    rescaleExpenses(userId, from, to, guard),
    rescalePremiumShares(owned.termVehicles, from, to, guard),
    rescaleReminders(db, owned.reminders, splits, from, to, guard),
  ];
}

export function rescaleLocks(db: AppHandle, userId: string): LockTarget[] {
  const owned = ownedMoneyRows(db, userId);
  const rows: [Table, SQL][] = [
    ...owned.plain,
    [expenses, owned.expenses],
    [insuranceTermVehicles, owned.termVehicles],
    [reminders, owned.reminders],
  ];
  return lockTargets(
    'no key update',
    rows.map(([table, where]) => sql`select 1 from ${table} where ${where}`)
  );
}

const splitColumns = {
  id: reminders.id,
  expenseAmount: reminders.expenseAmount,
  expenseSplitConfig: reminders.expenseSplitConfig,
};

export function readSplits(db: AppHandle, userId: string): Promise<SplitReminder[]> {
  return db
    .select(splitColumns)
    .from(reminders)
    .where(and(eq(reminders.userId, userId), isNotNull(reminders.expenseSplitConfig)));
}

export async function readSeenMoney(db: AppHandle, userId: string): Promise<SeenMoney | null> {
  const rows = await db
    .select({ currency: userPreferences.currencyUnit, ...splitColumns })
    .from(users)
    .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
    .leftJoin(
      reminders,
      and(eq(reminders.userId, users.id), isNotNull(reminders.expenseSplitConfig))
    )
    .where(eq(users.id, userId))
    .orderBy(reminders.id);
  const currency = rows[0]?.currency;
  if (!currency) return null;
  const splits = rows.flatMap(({ id, expenseAmount, expenseSplitConfig }) =>
    id === null ? [] : [{ id, expenseAmount, expenseSplitConfig }]
  );
  return { currency, splits };
}

export function splitsUnchanged(userId: string, splits: SplitReminder[]): SQL {
  const mine = sql`${reminders.userId} = ${userId} and ${reminders.expenseSplitConfig} is not null`;
  const count = (where: SQL) => sql`(select count(*) from ${reminders} where ${where})`;
  const total = sqlInt(splits.length);
  if (splits.length === 0) return sql`${count(mine)} = 0`;
  const seen = splits.map(
    ({ id, expenseAmount, expenseSplitConfig }) =>
      sql`(${typed(sql`${id}`, reminders.id)}, ${typed(sql`${sql.param(expenseAmount, reminders.expenseAmount)}`, reminders.expenseAmount)}, ${splitConfig(expenseSplitConfig)})`
  );
  const matching = sql`(select count(*) from ${reminders} join (values ${sql.join(seen, sql`, `)}) as seen (id, amount, config) on ${reminders.id} = seen.id where ${mine} and ${reminders.expenseAmount} is not distinct from seen.amount and ${reminders.expenseSplitConfig} = seen.config)`;
  return sql`${count(mine)} = ${total} and ${matching} = ${total}`;
}

export async function rescaleOwnedMoney(
  tx: AppHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  const splits = await readSplits(tx, userId);
  for (const statement of rescaleStatements(tx, userId, splits, from, to)) {
    await rawAll(tx, statement);
  }
}
