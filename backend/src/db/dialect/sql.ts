import { type Column, is, Name, SQL, type SQLWrapper, sql } from 'drizzle-orm';

export function sqlTrue(): SQL {
  return sql`TRUE`;
}

const SQL_TYPES = {
  sqlite: { bigint: 'INTEGER', real: 'REAL', text: 'TEXT' },
  pg: { bigint: 'BIGINT', real: 'DOUBLE PRECISION', text: 'TEXT' },
} as const;

export type SqlType = keyof (typeof SQL_TYPES)['sqlite'];

export interface JsonEdits {
  jsonTypeAt(json: SQLWrapper, key?: string): SQL<JsonType | null>;
  jsonStringAt(json: SQLWrapper, key: string): SQL<string | null>;
  jsonNumberAt(json: SQLWrapper, key: string): SQL<number | null>;
  jsonArrayEntries(json: SQLWrapper, key: string, alias: string): JsonArrayEntries;
  jsonWithNumberAt(json: SQLWrapper, key: string, value: SQLWrapper): SQL;
  jsonWithJsonAt(json: SQLWrapper, key: string, value: SQLWrapper): SQL;
  jsonAggregateInOrder(value: SQLWrapper, order: SQLWrapper): SQL;
}

export interface DialectSql extends JsonEdits {
  orderedJson: JsonEdits;
  jsonObjectInString(json: SQLWrapper): SQL;
  jsonStringOf(text: SQLWrapper): SQL;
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

export type JsonType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface JsonArrayEntries {
  source: SQL;
  index: SQL<number>;
  element: SQL;
  type: SQL<JsonType>;
}

function checkedKey(key: string): string {
  if (!/^[A-Za-z]\w*$/.test(key)) throw new TypeError(`json key ${key} is not a plain name`);
  return key;
}

const sqlitePath = (key?: string) => sql.raw(key === undefined ? `'$'` : `'$.${checkedKey(key)}'`);

const sqliteJsonType = (type: SQL) =>
  sql`(CASE ${type} WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' WHEN 'text' THEN 'string' WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' ELSE ${type} END)`;

const sqliteTypeAt = (json: SQLWrapper, key?: string) =>
  sqliteJsonType(
    sql`(CASE WHEN json_valid(${json}) THEN json_type(${json}, ${sqlitePath(key)}) END)`
  );

const sqliteJson: JsonEdits = {
  jsonTypeAt: (json, key) => sqliteTypeAt(json, key) as SQL<JsonType | null>,
  jsonStringAt: (json, key) =>
    sql<
      string | null
    >`(CASE WHEN ${sqliteTypeAt(json, key)} = 'string' THEN json_extract(${json}, ${sqlitePath(key)}) END)`,
  jsonNumberAt: (json, key) =>
    sql<
      number | null
    >`(CASE WHEN ${sqliteTypeAt(json, key)} = 'number' THEN json_extract(${json}, ${sqlitePath(key)}) END)`,
  jsonArrayEntries: (json, key, alias) => {
    const name = sql.identifier(alias);
    const array = sql`(CASE WHEN ${sqliteTypeAt(json, key)} = 'array' THEN ${json} ELSE '[]' END)`;
    return {
      source: sql`json_each(${array}, ${sqlitePath(key)}) AS ${name}`,
      index: sql<number>`CAST(${name}.key AS INTEGER)`,
      element: sql`${name}.value`,
      type: sqliteJsonType(sql`${name}.type`) as SQL<JsonType>,
    };
  },
  jsonWithNumberAt: (json, key, value) => sql`json_set(${json}, ${sqlitePath(key)}, ${value})`,
  jsonWithJsonAt: (json, key, value) => sql`json_set(${json}, ${sqlitePath(key)}, json(${value}))`,
  jsonAggregateInOrder: (value, order) => sql`json_group_array(json(${value}) ORDER BY ${order})`,
};

const sqliteStringText = (json: SQLWrapper) => sql`json_extract(${json}, '$')`;

const sqliteStrings: Pick<DialectSql, 'orderedJson' | 'jsonObjectInString' | 'jsonStringOf'> = {
  orderedJson: sqliteJson,
  jsonObjectInString: (json) =>
    sql`(CASE WHEN ${sqliteTypeAt(json)} = 'string' AND ${sqliteTypeAt(sqliteStringText(json))} = 'object' THEN ${sqliteStringText(json)} END)`,
  jsonStringOf: (text) => sql`json_quote(${text} || '')`,
};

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
  ...sqliteJson,
  ...sqliteStrings,
};

const utc = (column: Column) => sql`(to_timestamp(${column}) AT TIME ZONE 'UTC')`;
const jsonb = (value: SQLWrapper) => sql`(${value})::jsonb`;
const pgKey = (key: string) => sql.raw(`'${checkedKey(key)}'`);
const pgPath = (key: string) => sql.raw(`'{${checkedKey(key)}}'`);
const pgAt = (json: SQLWrapper, key: string) => sql`(${jsonb(json)} -> ${pgKey(key)})`;

const pgJson: JsonEdits = {
  jsonTypeAt: (json, key) =>
    sql<JsonType | null>`jsonb_typeof(${key === undefined ? jsonb(json) : pgAt(json, key)})`,
  jsonStringAt: (json, key) =>
    sql<
      string | null
    >`(CASE WHEN jsonb_typeof(${pgAt(json, key)}) = 'string' THEN ${jsonb(json)} ->> ${pgKey(key)} END)`,
  jsonNumberAt: (json, key) =>
    sql<
      number | null
    >`(CASE WHEN jsonb_typeof(${pgAt(json, key)}) = 'number' THEN CAST(${jsonb(json)} ->> ${pgKey(key)} AS NUMERIC) END)`,
  jsonArrayEntries: (json, key, alias) => {
    const name = sql.identifier(alias);
    const array = sql`(CASE WHEN jsonb_typeof(${pgAt(json, key)}) = 'array' THEN ${pgAt(json, key)} ELSE '[]'::jsonb END)`;
    return {
      source: sql`jsonb_array_elements(${array}) WITH ORDINALITY AS ${name}(value, ord)`,
      index: sql<number>`CAST(${name}.ord - 1 AS INTEGER)`,
      element: sql`${name}.value`,
      type: sql<JsonType>`jsonb_typeof(${name}.value)`,
    };
  },
  jsonWithNumberAt: (json, key, value) =>
    sql`jsonb_set(${jsonb(json)}, ${pgPath(key)}, to_jsonb(${value}))`,
  jsonWithJsonAt: (json, key, value) =>
    sql`jsonb_set(${jsonb(json)}, ${pgPath(key)}, ${jsonb(value)})`,
  jsonAggregateInOrder: (value, order) => sql`jsonb_agg(${jsonb(value)} ORDER BY ${order})`,
};

const asJson = (value: SQLWrapper) => sql`(${value})::json`;
const orderedAt = (json: SQLWrapper, key: string) => sql`(${asJson(json)} -> ${pgKey(key)})`;
const JSON_ENTRY = sql.identifier('json_entry');

function pgObjectWith(json: SQLWrapper, key: string, valueText: SQL): SQL {
  const kept = sql`CASE WHEN ${JSON_ENTRY}.key = ${pgKey(key)} THEN ${valueText} ELSE ${JSON_ENTRY}.value::text END`;
  const entries = sql`string_agg(to_json(${JSON_ENTRY}.key)::text || ':' || ${kept}, ',' ORDER BY ${JSON_ENTRY}.ord)`;
  const added = sql`CASE WHEN ${orderedAt(json, key)} IS NULL THEN ${sql.raw(`'"${checkedKey(key)}":'`)} || ${valueText} END`;
  return sql`(SELECT ('{' || concat_ws(',', ${entries}, ${added}) || '}')::json
    FROM json_each(${asJson(json)}) WITH ORDINALITY AS ${JSON_ENTRY}(key, value, ord))`;
}

const pgOrderedJson: JsonEdits = {
  jsonTypeAt: (json, key) =>
    sql<JsonType | null>`json_typeof(${key === undefined ? asJson(json) : orderedAt(json, key)})`,
  jsonStringAt: (json, key) =>
    sql<
      string | null
    >`(CASE WHEN json_typeof(${orderedAt(json, key)}) = 'string' THEN ${asJson(json)} ->> ${pgKey(key)} END)`,
  jsonNumberAt: (json, key) =>
    sql<
      number | null
    >`(CASE WHEN json_typeof(${orderedAt(json, key)}) = 'number' THEN CAST(${asJson(json)} ->> ${pgKey(key)} AS NUMERIC) END)`,
  jsonArrayEntries: (json, key, alias) => {
    const name = sql.identifier(alias);
    const array = sql`(CASE WHEN json_typeof(${orderedAt(json, key)}) = 'array' THEN ${orderedAt(json, key)} ELSE '[]'::json END)`;
    return {
      source: sql`json_array_elements(${array}) WITH ORDINALITY AS ${name}(value, ord)`,
      index: sql<number>`CAST(${name}.ord - 1 AS INTEGER)`,
      element: sql`${name}.value`,
      type: sql<JsonType>`json_typeof(${name}.value)`,
    };
  },
  jsonWithNumberAt: (json, key, value) => pgObjectWith(json, key, sql`to_json(${value})::text`),
  jsonWithJsonAt: (json, key, value) => pgObjectWith(json, key, sql`(${value})::text`),
  jsonAggregateInOrder: (value, order) =>
    sql`('[' || coalesce(string_agg((${value})::text, ',' ORDER BY ${order}), '') || ']')::json`,
};

const OBJECT_SHAPED_TEXT = sql.raw(String.raw`'^\s*\{.*\}\s*$'`);
const stringText = (json: SQLWrapper) => sql`(${jsonb(json)} #>> '{}')`;

const pgStrings: typeof sqliteStrings = {
  orderedJson: pgOrderedJson,
  jsonObjectInString: (json) =>
    sql`(CASE WHEN jsonb_typeof(${jsonb(json)}) = 'string' AND ${stringText(json)} ~ ${OBJECT_SHAPED_TEXT} THEN ${stringText(json)} END)`,
  jsonStringOf: (text) => sql`to_jsonb((${text})::text)`,
};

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
          return sql`(${m} || jsonb_build_object(${name}, ${JSON.stringify(value)}::jsonb))`;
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
              const added = sql`${JSON.stringify(value)}::jsonb`;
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
  ...pgJson,
  ...pgStrings,
};
