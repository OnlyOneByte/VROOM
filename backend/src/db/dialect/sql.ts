import { type Column, is, Name, SQL, type SQLWrapper, sql } from 'drizzle-orm';

export function sqlTrue(): SQL {
  return sql`TRUE`;
}

const SQL_TYPES = {
  sqlite: { bigint: 'INTEGER', real: 'REAL', text: 'TEXT' },
  pg: { bigint: 'BIGINT', real: 'DOUBLE PRECISION', text: 'TEXT' },
} as const;

export type SqlType = keyof (typeof SQL_TYPES)['sqlite'];

export interface DialectSql {
  extractMonth(column: Column): SQL<number>;
  formatYearMonth(column: Column): SQL<string>;
  toDateTimeString(column: Column): SQL<string>;
  jsonArraySome(array: SQLWrapper, test: (element: SQL) => SQL): SQL;
  jsonArrayIsEmpty(array: SQLWrapper): SQL;
  leftJoinJsonArrayElements(array: SQLWrapper, alias: string): { join: SQL; element: SQL };
  typedParam(value: string | number, type: SqlType): SQL;
  jsonMergePatch(object: SQLWrapper, patch: Record<string, unknown>): SQL;
  jsonAddMissingEntries(
    object: SQLWrapper,
    parent: string,
    entries: Record<string, Record<string, unknown>>
  ): SQL;
  writerLock(key: string): SQL | null;
  jsonAggregate(value: SQLWrapper): SQL;
  jsonTuple(values: SQLWrapper[]): SQL;
  jsonRecord(fields: Record<string, SQLWrapper>): SQL;
  jsonEquals(column: SQLWrapper, json: string | null): SQL;
}

function jsonPairs(fields: Record<string, SQLWrapper>): SQL {
  return sql.join(
    Object.entries(fields).map(([key, value]) => {
      if (!/^[A-Za-z]\w*$/.test(key)) throw new TypeError(`jsonRecord: bad key ${key}`);
      return sql`${sql.raw(`'${key}'`)}, ${value}`;
    }),
    sql`, `
  );
}

const listOf = (values: SQLWrapper[]) => sql.join(values, sql`, `);

function checkedParam(value: string | number, type: SqlType): string | number {
  if (type === 'bigint' && !Number.isSafeInteger(value)) {
    throw new TypeError(`typedParam: ${String(value)} is not a whole number`);
  }
  return value;
}

function checkedParent(parent: string): string {
  if (!/^[A-Za-z]\w*$/.test(parent)) {
    throw new TypeError(`jsonAddMissingEntries: bad key ${parent}`);
  }
  return parent;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const sqliteSql: DialectSql = {
  // Timestamp columns store Unix seconds. 'unixepoch' is required, or SQLite reads the value as a Julian day.
  extractMonth: (column) => sql<number>`cast(strftime('%m', ${column}, 'unixepoch') as integer)`,
  formatYearMonth: (column) => sql<string>`strftime('%Y-%m', ${column}, 'unixepoch')`,
  toDateTimeString: (column) => sql<string>`datetime(${column}, 'unixepoch')`,
  jsonArraySome: (array, test) =>
    sql`EXISTS (SELECT 1 FROM json_each(${array}) AS je WHERE ${test(sql`je.value`)})`,
  jsonArrayIsEmpty: (array) => sql`NOT EXISTS (SELECT 1 FROM json_each(${array}))`,
  leftJoinJsonArrayElements: (array, alias) => {
    const name = sql.identifier(alias);
    return {
      join: sql`LEFT JOIN json_each(${array}) AS ${name} ON ${sqlTrue()}`,
      element: sql`${name}.value`,
    };
  },
  typedParam: (value, type) =>
    sql`CAST(${checkedParam(value, type)} AS ${sql.raw(SQL_TYPES.sqlite[type])})`,
  jsonMergePatch: (object, patch) =>
    sql`json_patch(coalesce(${object}, '{}'), ${JSON.stringify(patch)})`,
  jsonAddMissingEntries: (object, parent, entries) => {
    const key = checkedParent(parent);
    return Object.entries(entries).reduce(
      (merged, [entry, value]) =>
        sql`json_patch(${merged}, json_object(${key}, json_object(${entry}, json(CASE WHEN EXISTS (SELECT 1 FROM json_each(${object}, ${`$.${key}`}) WHERE key = ${entry}) THEN '{}' ELSE ${JSON.stringify(value)} END))))`,
      sql`coalesce(${object}, '{}')`
    );
  },
  writerLock: () => null,
  jsonAggregate: (value) => sql`json_group_array(${value})`,
  jsonTuple: (values) => sql`json_array(${listOf(values)})`,
  jsonRecord: (fields) => sql`json_object(${jsonPairs(fields)})`,
  jsonEquals: (column, json) => sql`json(${column}) is json(${json})`,
};

const utc = (column: Column) => sql`(to_timestamp(${column}) AT TIME ZONE 'UTC')`;
const jsonb = (value: SQLWrapper) => sql`(${value})::jsonb`;
const jsonbFromTextParam = (value: unknown) => sql`(${JSON.stringify(value)}::text)::jsonb`;

type NextAlias = () => Name;

const ALIAS = /^jv(\d+)$/;

function highestAlias(chunk: unknown): number {
  if (is(chunk, SQL)) return Math.max(-1, ...chunk.queryChunks.map(highestAlias));
  if (is(chunk, Name)) return Number(ALIAS.exec(chunk.value)?.[1] ?? -1);
  return -1;
}

function aliasesAfter(...inputs: unknown[]): NextAlias {
  let next = Math.max(-1, ...inputs.map(highestAlias)) + 1;
  return () => sql.identifier(`jv${next++}`);
}

function bindOnce(value: SQL, use: (bound: SQL) => SQL, alias: NextAlias): SQL {
  const name = alias();
  return sql`(SELECT ${use(sql`${name}.m`)} FROM (SELECT ${value} AS m OFFSET 0) AS ${name})`;
}

const objectOr = (m: SQL) =>
  sql`(CASE WHEN jsonb_typeof(${m}) = 'object' THEN ${m} ELSE '{}'::jsonb END)`;

const asObject = (value: SQL, alias: NextAlias) => bindOnce(value, objectOr, alias);

function pgMergePatch(target: SQL, patch: Record<string, unknown>, alias: NextAlias): SQL {
  return Object.entries(patch).reduce(
    (merged, [key, value]) =>
      bindOnce(
        merged,
        (m) => {
          const name = sql`${key}::text`;
          if (value === null) return sql`(${m} - ${name})`;
          if (isPlainObject(value)) {
            const child = pgMergePatch(sql`(${m} -> ${name})`, value, alias);
            return sql`(${m} || jsonb_build_object(${name}, ${child}))`;
          }
          return sql`(${m} || jsonb_build_object(${name}, ${jsonbFromTextParam(value)}))`;
        },
        alias
      ),
    asObject(target, alias)
  );
}

function pgAddMissing(
  object: SQLWrapper,
  parent: string,
  entries: Record<string, Record<string, unknown>>
): SQL {
  const key = sql`${checkedParent(parent)}::text`;
  const alias = aliasesAfter(object);
  const original = (entry: string) =>
    sql`(jsonb_typeof(${jsonb(object)} -> ${key}) = 'object' AND (${jsonb(object)} -> ${key}) ? ${entry}::text)`;
  return Object.entries(entries).reduce(
    (merged, [entry, value]) =>
      bindOnce(
        merged,
        (m) =>
          bindOnce(
            objectOr(sql`(${m} -> ${key})`),
            (p) => {
              const kept = objectOr(sql`(${p} -> ${entry}::text)`);
              const added = jsonbFromTextParam(value);
              const next = sql`(CASE WHEN ${original(entry)} THEN ${kept} ELSE ${added} END)`;
              return sql`(${m} || jsonb_build_object(${key}, ${p} || jsonb_build_object(${entry}::text, ${next})))`;
            },
            alias
          ),
        alias
      ),
    asObject(sql`coalesce(${jsonb(object)}, '{}'::jsonb)`, alias)
  );
}

export const pgSql: DialectSql = {
  extractMonth: (column) => sql<number>`cast(extract(month from ${utc(column)}) as integer)`,
  formatYearMonth: (column) => sql<string>`to_char(${utc(column)}, 'YYYY-MM')`,
  toDateTimeString: (column) => sql<string>`to_char(${utc(column)}, 'YYYY-MM-DD HH24:MI:SS')`,
  jsonArraySome: (array, test) =>
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jsonb(array)}) AS je(value) WHERE ${test(sql`je.value`)})`,
  jsonArrayIsEmpty: (array) =>
    sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${jsonb(array)}))`,
  leftJoinJsonArrayElements: (array, alias) => {
    const name = sql.identifier(alias);
    return {
      join: sql`LEFT JOIN LATERAL jsonb_array_elements_text(${jsonb(array)}) AS ${name}(value) ON ${sqlTrue()}`,
      element: sql`${name}.value`,
    };
  },
  typedParam: (value, type) =>
    sql`CAST(${checkedParam(value, type)} AS ${sql.raw(SQL_TYPES.pg[type])})`,
  jsonMergePatch: (object, patch) =>
    pgMergePatch(sql`${jsonb(object)}`, patch, aliasesAfter(object)),
  jsonAddMissingEntries: pgAddMissing,
  writerLock: (key) => sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  jsonAggregate: (value) => sql`coalesce(json_agg(${value}), '[]')`,
  jsonTuple: (values) => sql`json_build_array(${listOf(values)})`,
  jsonRecord: (fields) => sql`json_build_object(${jsonPairs(fields)})`,
  jsonEquals: (column, json) => sql`${column} is not distinct from cast(${json} as jsonb)`,
};
