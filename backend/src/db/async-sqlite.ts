import type { Database, Statement } from 'bun:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { drizzle, type SqliteRemoteResult } from 'drizzle-orm/sqlite-proxy';
import { UPKEEP_QUERIES } from './dialect';
import { checkTransactionOptions, type TxMode } from './handle';
import * as schema from './sqlite/schema';
import { noteSent, noteStatement, tracedStatement } from './statement-count';

const STATEMENT_CACHE_SIZE = 500;
export const TRANSACTION_CONTROL = /^(commit|end|rollback|release)\b/i;
export const OPENING = /^(begin|savepoint)\b/i;
const BEGIN = /^begin\b/i;
const ROLLBACK = /^rollback\b/i;
const LEADING_WHITESPACE_SEMICOLONS_AND_COMMENTS =
  /^(?:[\s;]+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*/;

export function statementHead(query: string): string {
  return query.replace(LEADING_WHITESPACE_SEMICOLONS_AND_COMMENTS, '');
}
function countUnlessControl(head: string): void {
  if (!OPENING.test(head) && !TRANSACTION_CONTROL.test(head)) noteStatement();
}

const GUARDED_METHODS = ['prepare', 'query', 'run', 'exec', 'transaction'] as const;
const RAW_QUERY_METHODS = ['run', 'all', 'get', 'values'] as const;

type SqlSource = string | { getSQL(): unknown };
type Dialect = { sqlToQuery(sql: unknown): { sql: string } };

function refuseRawControl(target: object, dialect: Dialect, currentSession: () => object): void {
  for (const name of RAW_QUERY_METHODS) {
    const original = (target as Record<string, (query: SqlSource) => unknown>)[name];
    Object.assign(target, {
      [name](query: SqlSource) {
        const text = statementHead(
          typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql
        );
        if (OPENING.test(text) || TRANSACTION_CONTROL.test(text)) {
          throw new RawTransactionControlError();
        }
        const session = currentSession();
        const pinned = Object.create(target, {
          session: { value: name === 'all' || name === 'get' ? named(session) : session },
        });
        return original.call(pinned, query);
      },
    });
  }
}

type Method = 'run' | 'all' | 'values' | 'get' | 'namedAll' | 'namedGet';
type RawClient = (query: string, params: unknown[], method: Method) => Promise<unknown>;

function named(session: object): object {
  const { client } = session as { client: RawClient };
  return Object.create(session, {
    client: {
      value: (query: string, params: unknown[], method: Method) =>
        client(
          query,
          params,
          method === 'all' ? 'namedAll' : method === 'get' ? 'namedGet' : method
        ),
    },
  });
}

export class TransactionEndedError extends Error {
  constructor() {
    super('A query ran after its transaction had ended; await every query inside the callback');
  }
}

let lateQueryListener: ((error: TransactionEndedError) => void) | null = null;

export function reportLateQueries(listener: ((error: TransactionEndedError) => void) | null): void {
  lateQueryListener = listener;
}

export function lateQuery(): TransactionEndedError {
  const error = new TransactionEndedError();
  lateQueryListener?.(error);
  return error;
}

export class TransactionRolledBackError extends Error {
  constructor() {
    super(
      'This transaction was rolled back after an earlier error, so the rest was refused; run a statement whose failure you catch in a nested transaction'
    );
  }
}

export class RawTransactionControlError extends Error {
  constructor() {
    super('Raw BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE is refused; use transaction()');
  }
}

export class SyncQueryInAsyncTransactionError extends Error {
  constructor() {
    super(
      'A synchronous query ran on this connection while an async transaction was open; move it to the async database'
    );
  }
}

export const insideAny = new AsyncLocalStorage<boolean>();

export function inAsyncTransaction(): boolean {
  return insideAny.getStore() === true;
}

const opened = new WeakMap<Database, ReturnType<typeof createAsyncDatabase>>();

export function openAsyncDatabase(sqlite: Database) {
  let handle = opened.get(sqlite);
  if (!handle) {
    handle = createAsyncDatabase(sqlite);
    opened.set(sqlite, handle);
  }
  return handle;
}

export const sqliteOnlyMethods = ['all', 'get', 'run', 'values', 'batch', '$client'] as const;
type SqliteOnly = (typeof sqliteOnlyMethods)[number];

type Narrowed = SqliteOnly | 'transaction';

interface PortableTransactions {
  transaction<T>(
    callback: (tx: AsyncTransaction) => Promise<T>,
    config?: { mode?: TxMode; behavior?: never }
  ): Promise<T>;
}

export type SqliteAppDatabase = ReturnType<typeof openAsyncDatabase>['db'];
export type AsyncAppDatabase = Omit<SqliteAppDatabase, Narrowed> & PortableTransactions;
export type AsyncHandle = Omit<
  BaseSQLiteDatabase<'async', SqliteRemoteResult, typeof schema>,
  Narrowed
> &
  PortableTransactions;
export type AsyncTransaction = Omit<
  Parameters<Parameters<SqliteAppDatabase['transaction']>[0]>[0],
  Narrowed
> &
  PortableTransactions;

function createAsyncDatabase(sqlite: Database) {
  type Scope = {
    ended: boolean;
    sealed: boolean;
    begun: boolean;
    depth: number;
    failedDepth: number | null;
    nest: Transaction['transaction'];
    root: Scope;
    queue: Promise<unknown>;
    nested: Promise<unknown> | null;
  };
  const scopes = new AsyncLocalStorage<Scope>();
  const outside = new AsyncLocalStorage<true>();
  type Client = (query: string, params: unknown[], method: Method) => Promise<unknown>;
  type Session = { client: Client };
  const scopedSessions = new WeakMap<Scope, Session>();
  let open: Scope | null = null;
  let closed: Promise<void> = Promise.resolve();
  const statements = new Map<string, Statement>();
  let executing = false;

  for (const name of GUARDED_METHODS) {
    const original = (sqlite[name] as (...args: unknown[]) => unknown).bind(sqlite);
    Object.assign(sqlite, {
      [name]: (...args: unknown[]) => {
        if (open && !executing) throw new SyncQueryInAsyncTransactionError();
        return original(...args);
      },
    });
  }

  function prepare(query: string): Statement {
    let statement = statements.get(query);
    if (statement) {
      statements.delete(query);
    } else {
      statement = sqlite.prepare(query);
      if (statements.size >= STATEMENT_CACHE_SIZE) {
        const oldest = statements.keys().next().value as string;
        statements.get(oldest)?.finalize();
        statements.delete(oldest);
      }
    }
    statements.set(query, statement);
    return statement;
  }

  function upkeep(kind: keyof typeof UPKEEP_QUERIES): unknown {
    const was = executing;
    executing = true;
    try {
      return sqlite.query(UPKEEP_QUERIES[kind]).get();
    } finally {
      executing = was;
    }
  }

  function execute(query: string, params: unknown[], method: Method) {
    executing = true;
    try {
      const statement = prepare(query);
      if (method === 'run') return { rows: [], ...statement.run(...(params as never[])) };
      if (method === 'namedAll') return { rows: statement.all(...(params as never[])) };
      if (method === 'namedGet') {
        return { rows: (statement.get(...(params as never[])) ?? undefined) as never };
      }
      const rows = statement.values(...(params as never[]));
      return { rows: method === 'get' ? rows[0] : rows };
    } finally {
      executing = false;
    }
  }

  function checkControl(scope: Scope | undefined, query: string): void {
    if (!scope) {
      if (OPENING.test(query) || TRANSACTION_CONTROL.test(query)) {
        throw new RawTransactionControlError();
      }
    } else if (OPENING.test(query)) {
      if (scope.begun) throw new RawTransactionControlError();
      scope.begun = true;
    } else if (TRANSACTION_CONTROL.test(query) && !scope.sealed) {
      throw new RawTransactionControlError();
    }
  }

  function hasEnded(scope: Scope | undefined, query = ''): boolean {
    if (!scope) return false;
    if (scope.ended || scope.root.ended) return true;
    return (scope.sealed || scope.root.sealed) && !TRANSACTION_CONTROL.test(query);
  }

  function gated(query: string, params: unknown[], method: Method) {
    return tracedStatement(() => gatedNow(query, params, method));
  }

  async function gatedNow(query: string, params: unknown[], method: Method) {
    const scope = scopes.getStore();
    const head = statementHead(query);
    checkControl(scope, head);
    if (scope && ROLLBACK.test(head) && !sqlite.inTransaction) return { rows: [] };
    if (hasEnded(scope, head)) throw lateQuery();
    while (open && scope?.root !== open) await closed;
    while (scope?.nested) await scope.nested.catch(() => undefined);
    if (scope && !sqlite.inTransaction && !BEGIN.test(head)) {
      scope.root.ended = true;
      throw new TransactionRolledBackError();
    }
    countUnlessControl(head);
    noteSent(head);
    return statementIn(scope, head, query, params, method);
  }

  function statementIn(
    scope: Scope | undefined,
    head: string,
    query: string,
    params: unknown[],
    method: Method
  ) {
    const control = OPENING.test(head) || TRANSACTION_CONTROL.test(head);
    if (!scope || (control && !ROLLBACK.test(head))) return execute(query, params, method);
    if (!control && scope.root.failedDepth !== null) throw new TransactionRolledBackError();
    try {
      return execute(query, params, method);
    } catch (error) {
      const depth = control ? 0 : scope.depth;
      scope.root.failedDepth = Math.min(scope.root.failedDepth ?? depth, depth);
      throw error;
    }
  }

  const failedWithin = (scope: Scope) =>
    scope.root.failedDepth !== null && scope.root.failedDepth >= scope.depth;

  async function refuseIfFailed<T>(scope: Scope, run: () => Promise<T>): Promise<T> {
    const result = await run();
    if (failedWithin(scope)) throw new TransactionRolledBackError();
    return result;
  }

  type Result = { rows: unknown[] };

  async function runInOrder(
    queries: { sql: string; params: unknown[]; method: Method }[]
  ): Promise<Result[]> {
    const results: Result[] = [];
    for (const { sql, params, method } of queries) {
      results.push(await gated(sql, params, method));
    }
    return results;
  }

  const db = drizzle(
    (query, params, method) => gated(query, params, method),
    (queries): Promise<Result[]> => transaction(() => runInOrder(queries)),
    { schema }
  );

  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const begin = db.transaction.bind(db);
  const dialect = (db as unknown as { dialect: Dialect }).dialect;
  const baseSession = (db as unknown as { session: Session }).session;
  const currentSession = () => sessionFor(scopes.getStore());
  refuseRawControl(db, dialect, currentSession);
  bindBuildersToScope(db);

  function sessionFor(scope: Scope | undefined): Session {
    if (!scope) return baseSession;
    let session = scopedSessions.get(scope);
    if (!session) {
      const client: Client = (query, params, method) =>
        scopes.getStore() || outside.getStore()
          ? baseSession.client(query, params, method)
          : scopes.run(scope, () => baseSession.client(query, params, method));
      session = Object.create(baseSession, { client: { value: client } }) as Session;
      scopedSessions.set(scope, session);
    }
    return session;
  }

  function bindBuildersToScope(target: object): void {
    const relational = Object.values((target as { query: object }).query);
    for (const holder of [target, ...relational]) {
      Object.defineProperty(holder, 'session', {
        configurable: true,
        get: currentSession,
      });
    }
  }

  async function sealWhenSettled<T>(scope: Scope, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      scope.sealed = true;
    }
  }

  function adopt(tx: Transaction): Transaction['transaction'] {
    refuseRawControl(tx, dialect, currentSession);
    bindBuildersToScope(tx);
    const nest = tx.transaction.bind(tx);
    Object.assign(tx, { transaction });
    return nest;
  }

  function joinOpen<T>(parent: Scope, callback: (tx: Transaction) => Promise<T>): Promise<T> {
    const run = parent.queue.then(() => {
      if (hasEnded(parent)) throw lateQuery();
      if (parent.root.failedDepth !== null) throw new TransactionRolledBackError();
      const child = {
        ended: false,
        sealed: false,
        begun: false,
        depth: parent.depth + 1,
        failedDepth: null,
        root: parent.root,
        queue: Promise.resolve(),
        nested: null,
      } as Scope;
      const savepoint = scopes
        .run(child, () =>
          parent.nest((tx) => {
            child.nest = adopt(tx);
            return sealWhenSettled(child, () => refuseIfFailed(child, () => callback(tx)));
          })
        )
        .catch((error: unknown) => {
          if (failedWithin(child)) child.root.failedDepth = null;
          throw error;
        });
      parent.nested = savepoint;
      return savepoint.finally(() => {
        child.ended = true;
        parent.nested = null;
      });
    });
    parent.queue = run.catch(() => undefined);
    return run;
  }

  async function transaction<T>(
    callback: (tx: Transaction) => Promise<T>,
    config: { mode?: TxMode } = {}
  ): Promise<T> {
    checkTransactionOptions(config);
    const outer = scopes.getStore();
    if (hasEnded(outer)) throw lateQuery();
    if (outer) return joinOpen(outer, callback);
    while (open) await closed;
    let close: () => void = () => undefined;
    closed = new Promise((resolve) => {
      close = resolve;
    });
    const scope = {
      ended: false,
      sealed: false,
      begun: false,
      depth: 0,
      failedDepth: null,
      queue: Promise.resolve(),
      nested: null,
    } as Scope;
    scope.root = scope;
    open = scope;
    try {
      return await insideAny.run(true, () =>
        scopes.run(scope, () =>
          begin(
            (tx) => {
              scope.nest = adopt(tx);
              return sealWhenSettled(scope, () => refuseIfFailed(scope, () => callback(tx)));
            },
            { behavior: config.mode === 'read' ? 'deferred' : 'immediate' }
          )
        )
      );
    } finally {
      scope.ended = true;
      open = null;
      close();
    }
  }

  function outsideTransaction<T>(fn: () => T | PromiseLike<T>): Promise<T> {
    return insideAny.run(false, () =>
      scopes.exit(() => outside.run(true, () => Promise.resolve().then(fn)))
    );
  }

  Object.assign(db, { transaction });
  return {
    db: db as typeof db & { transaction: typeof transaction },
    transaction,
    outsideTransaction,
    upkeep,
  };
}
