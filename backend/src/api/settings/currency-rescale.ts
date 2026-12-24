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
import {
  type JsonEdits,
  jsonEdits,
  jsonObjectInString,
  jsonStringOf,
  orderedJson,
  rawAll,
  typedParam,
} from '../../db/dialect';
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
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import { UPDATED_AT_STEP_MS } from '../expenses/updated-at';
import { MONEY_CENTS_FIELDS } from '../sync/money-rescale';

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

function floorOf(value: SQL): SQL {
  const whole = sql`cast(${value} as bigint)`;
  return sql`(${whole} - case when ${value} < ${whole} then 1 else 0 end)`;
}

function roundedHalfAway(value: SQL, from: number, to: number): SQL {
  const ratio = sql`(${value} * ${sqlInt(to)} * 1.0 / ${sqlInt(from)})`;
  return sql`case when ${ratio} < 0 then -${floorOf(sql`-${ratio} + 0.5`)} else ${floorOf(sql`${ratio} + 0.5`)} end`;
}

const ALLOCATIONS = 'allocations';
const AMOUNT = 'amount';

function isRescalableSplit(json: JsonEdits, config: SQLWrapper): SQL {
  const allocation = json.jsonArrayEntries(config, ALLOCATIONS, 'allocation');
  const amountType = json.jsonTypeAt(allocation.element, AMOUNT);
  return sql`${json.jsonTypeAt(config)} = 'object' and ${json.jsonStringAt(config, 'method')} = 'absolute'
    and exists (select 1 from ${allocation.source})
    and not exists (select 1 from ${allocation.source} where ${allocation.type} <> 'object' or coalesce(${amountType}, 'missing') <> 'number')`;
}

function rescaledSplit(
  json: JsonEdits,
  config: SQLWrapper,
  total: Column,
  from: number,
  to: number
): SQL {
  const allocation = json.jsonArrayEntries(config, ALLOCATIONS, 'allocation');
  const amount = json.jsonNumberAt(allocation.element, AMOUNT);
  const [scaleTo, scaleFrom] = [sqlInt(to), sqlInt(from)];
  const parts = sql`select ${allocation.index} as idx, ${allocation.element} as element,
    ${floorOf(sql`${amount} + 0.5`)} as part, sum(${amount}) over () as raw_total from ${allocation.source}`;
  const newTotal = sql`case when ${total} is null then ${roundedHalfAway(sql`raw_total`, from, to)} else ${rescaledMoney(total, from, to)} end`;
  const remainders = sql`select idx, element, part, ${newTotal} as total,
    ((part * ${scaleTo}) % ${scaleFrom} + ${scaleFrom}) % ${scaleFrom} as remainder from (${parts}) as parts`;
  const floored = sql`select idx, element, total, remainder, (part * ${scaleTo} - remainder) / ${scaleFrom} as floored
    from (${remainders}) as remainders`;
  const shares = sql`select idx, element, floored + case when row_number() over (order by remainder desc, idx)
    <= total - cast(sum(floored) over () as bigint) then 1 else 0 end as share from (${floored}) as floored`;
  const allocations = sql`(select ${json.jsonAggregateInOrder(json.jsonWithNumberAt(sql`element`, AMOUNT, sql`share`), sql`idx`)} from (${shares}) as shares)`;
  return json.jsonWithJsonAt(config, ALLOCATIONS, allocations);
}

function rescaledSplitConfig(config: Column, total: Column, from: number, to: number): SQL {
  const wrapped = jsonObjectInString(config);
  const rescaledWrapped = jsonStringOf(rescaledSplit(orderedJson, wrapped, total, from, to));
  return sql`case when ${isRescalableSplit(jsonEdits, config)} then ${rescaledSplit(jsonEdits, config, total, from, to)}
    when ${isRescalableSplit(orderedJson, wrapped)} then ${rescaledWrapped} else ${config} end`;
}

function rescaleReminders(db: AppHandle, owned: SQL, from: number, to: number, guard?: SQL): SQL {
  return db
    .update(reminders)
    .set({
      ...rescaledSet(reminders, from, to),
      expenseSplitConfig: rescaledSplitConfig(
        reminders.expenseSplitConfig,
        reminders.expenseAmount,
        from,
        to
      ),
    })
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
    termVehicles: inArray(insuranceTermVehicles.termId, ownedTerms) as SQL,
    reminders: eq(reminders.userId, userId),
  };
}

export function rescaleLockTargets(db: AppHandle, userId: string): LockTarget[] {
  const owned = ownedMoneyRows(db, userId);
  const rows = (table: Table, where: SQL | undefined) => sql`select 1 from ${table} where ${where}`;
  return lockTargets('no key update', [
    ...owned.plain.map(([table, where]) => rows(table, where)),
    rows(expenses, eq(expenses.userId, userId)),
    rows(
      insuranceTermVehicles,
      and(isNotNull(insuranceTermVehicles.premiumAmount), owned.termVehicles)
    ),
  ]);
}

export type StepGuard = (step: number) => SQL | undefined;

export function rescaleStatements(
  db: AppHandle,
  userId: string,
  from: number,
  to: number,
  guard: StepGuard = () => undefined
): SQL[] {
  const owned = ownedMoneyRows(db, userId);
  const plain = owned.plain.map(([table, rows], step) =>
    db
      .update(table)
      .set(rescaledSet(table, from, to))
      .where(and(rows, guard(step)))
      .getSQL()
  );
  const next = plain.length;
  return [
    ...plain,
    rescaleExpenses(userId, from, to, guard(next)),
    rescalePremiumShares(owned.termVehicles, from, to, guard(next + 1)),
    rescaleReminders(db, owned.reminders, from, to, guard(next + 2)),
  ];
}

export async function rescaleOwnedMoney(
  tx: AppHandle,
  userId: string,
  from: number,
  to: number
): Promise<void> {
  for (const statement of rescaleStatements(tx, userId, from, to)) {
    await rawAll(tx, statement);
  }
}
