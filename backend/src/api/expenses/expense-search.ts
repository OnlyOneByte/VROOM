import { eq, type SQL, sql } from 'drizzle-orm';
import { jsonArraySome } from '../../db/dialect';
import { expenses, vehicles } from '../../db/schema';

const CURRENCY_AROUND = /^\p{Sc}?\s*(.*?)\s*\p{Sc}?$/u;
const DECIMAL_TAIL = /^(.*\d)[.,](\d{1,2})$/;
const GROUPED_WHOLE = /^\d{1,3}(?<sep>[.,\s])\d{3}(?:\k<sep>\d{3})*$/;

function parseWhole(digits: string, decimalMark?: string): number | null {
  if (/^\d+$/.test(digits)) return Number(digits);
  const grouped = GROUPED_WHOLE.exec(digits);
  if (!grouped || grouped.groups?.sep === decimalMark) return null;
  return Number(digits.replace(/\D/g, ''));
}

export function parseAmountTerm(term: string): { whole: number; cents?: number } | null {
  const core = CURRENCY_AROUND.exec(term)?.[1] ?? '';
  const decimal = DECIMAL_TAIL.exec(core);
  if (decimal) {
    const whole = parseWhole(decimal[1] ?? '', core.charAt(decimal[1]?.length ?? 0));
    if (whole !== null) return { whole, cents: Number((decimal[2] ?? '').padEnd(2, '0')) };
  }
  const whole = parseWhole(core);
  return whole === null ? null : { whole };
}

const THOUSANDTHS_TAIL = /^(.*\d)[.,](\d{3})$/;
const THOUSANDTHS_SCALE = 1000;

function thousandthsCondition(term: string, scale: number): SQL | undefined {
  if (scale !== THOUSANDTHS_SCALE) return undefined;
  const core = CURRENCY_AROUND.exec(term)?.[1] ?? '';
  const tail = THOUSANDTHS_TAIL.exec(core);
  if (!tail) return undefined;
  const whole = parseWhole(tail[1] ?? '', core.charAt(tail[1]?.length ?? 0));
  if (whole === null) return undefined;
  return eq(expenses.expenseAmount, whole * scale + Number(tail[2]));
}

function parsedAmountCondition(term: string, scale: number): SQL | undefined {
  const amount = parseAmountTerm(term);
  if (!amount) return undefined;
  const whole = amount.whole * scale;
  if (amount.cents === undefined) {
    return sql`(${expenses.expenseAmount} >= ${whole} AND ${expenses.expenseAmount} < ${whole + scale})`;
  }
  const minor = (amount.cents * scale) / 100;
  return Number.isInteger(minor) ? eq(expenses.expenseAmount, whole + minor) : undefined;
}

function amountCondition(term: string, scale: number): SQL | undefined {
  const parsed = parsedAmountCondition(term, scale);
  const thousandths = thousandthsCondition(term, scale);
  if (parsed && thousandths) return sql`(${parsed} OR ${thousandths})`;
  return parsed ?? thousandths;
}

export function searchCondition(search: string, scale: number): SQL {
  const escaped = search.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const pattern = `%${escaped}%`;
  const like = (column: SQL) => sql`lower(${column}) LIKE ${pattern} ESCAPE '\\'`;
  const amount = amountCondition(search, scale);
  return sql`(${like(sql`${expenses.description}`)}
    OR ${like(sql`${expenses.category}`)}
    OR ${like(sql`${expenses.location}`)}
    OR ${jsonArraySome(expenses.tags, like)}
    OR EXISTS (SELECT 1 FROM ${vehicles} WHERE ${vehicles.id} = ${expenses.vehicleId}
      AND (${like(sql`${vehicles.nickname}`)} OR ${like(sql`${vehicles.make}`)} OR ${like(sql`${vehicles.model}`)}))
    ${amount ? sql`OR ${amount}` : sql``})`;
}
