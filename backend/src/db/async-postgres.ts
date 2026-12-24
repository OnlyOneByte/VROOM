import { AsyncLocalStorage } from 'node:async_hooks';
import type { PGlite } from '@electric-sql/pglite';
import type { ReservedSQL } from 'bun';
import type { SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { logger } from '../utils/logger';
import {
  type AsyncAppDatabase,
  lateQuery,
  OPENING,
  RawTransactionControlError,
  statementHead,
  TRANSACTION_CONTROL,
  TransactionRolledBackError,
} from './async-sqlite';
import { checkTransactionOptions, insideAny, type TxMode } from './handle';
import * as schema from './pg/schema';
import { PoolBusyError } from './pool-busy';
import { noteSent, noteSentTogether, noteStatement, tracedStatement } from './statement-count';

type RowMode = 'array' | 'object';

export interface PgConnection {
  query(text: string, params: unknown[], rowMode: RowMode): Promise<unknown[]>;
}

export function pgliteConnection(client: PGlite): PgConnection {
  return {
    async query(text, params, rowMode) {
      return (await client.query(text, params, { rowMode })).rows;
    },
  };
}

type BunReservedSql = Pick<ReservedSQL, 'unsafe'> &
  ((strings: TemplateStringsArray) => PromiseLike<unknown[]>);

const PREPARED_CONTROL = new Map<string, (reserved: BunReservedSql) => PromiseLike<unknown[]>>([
  ['BEGIN', (reserved) => reserved`BEGIN`],
  ['COMMIT', (reserved) => reserved`COMMIT`],
]);

export function bunSqlConnection(reserved: BunReservedSql): PgConnection {
  return {
    async query(text, params, rowMode) {
      const control = params.length === 0 ? PREPARED_CONTROL.get(text) : undefined;
      if (control) return control(reserved);
      const query = reserved.unsafe(text, params);
      return rowMode === 'array' ? query.values() : query;
    },
  };
}

const POSTGRES_CONTROL = /^(start\s+transaction|abort|prepare\s+transaction)\b/i;
const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;

export class MultipleStatementsError extends Error {
  constructor() {
    super('One query may hold one statement; split it into separate queries');
  }
}

function hasSecondStatement(text: string): boolean {
  return /;\s*\S/.test(text.replace(QUOTED_OR_COMMENT, ''));
}

interface Lane {
  connection: PgConnection;
  open: Scope | null;
  running: boolean;
  chain: Promise<unknown>;
}

interface CallWait {
  since: number;
  warned: boolean;
}

interface Scope {
  root: Scope;
  lane: Lane;
  depth: number;
  ended: boolean;
  sealed: boolean;
  aborted: boolean;
  failedDepth: number | null;
  queue: Promise<unknown>;
  nested: Promise<unknown> | null;
}

const RETRY = Symbol('retry');

export const SLOW_CONNECTION_WAIT_MS = 1000;
export const CONNECTION_WAIT_LIMIT_MS = 15_000;

export interface PoolWaitLimits {
  slowMs?: number;
  limitMs?: number;
}

type Client = (
  text: string,
  params: unknown[],
  method: 'all' | 'execute'
) => Promise<{
  rows: unknown[];
}>;

export function openAsyncPostgres(
  connections: PgConnection | readonly PgConnection[],
  { slowMs = SLOW_CONNECTION_WAIT_MS, limitMs = CONNECTION_WAIT_LIMIT_MS }: PoolWaitLimits = {}
) {
  const scopes = new AsyncLocalStorage<Scope>();
  const outside = new AsyncLocalStorage<true>();
  const lanes: Lane[] = [connections].flat().map((connection) => ({
    connection,
    open: null,
    running: false,
    chain: Promise.resolve(),
  }));
  if (lanes.length === 0) throw new Error('A Postgres pool needs at least one connection');
  let cursor = 0;

  function serial<T>(lane: Lane, run: () => Promise<T>): Promise<T> {
    const next = lane.chain.then(run, run);
    lane.chain = next.catch(() => undefined);
    return next;
  }

  function idleLane(): Lane | undefined {
    for (let step = 0; step < lanes.length; step++) {
      const lane = lanes[(cursor + step) % lanes.length];
      if (lane && !lane.open && !lane.running) {
        cursor = (cursor + step + 1) % lanes.length;
        return lane;
      }
    }
    return undefined;
  }

  let vacancy = Promise.withResolvers<void>();

  function vacate(): void {
    const freed = vacancy;
    vacancy = Promise.withResolvers<void>();
    freed.resolve();
  }

  const startWait = (): CallWait => ({ since: performance.now(), warned: false });

  function giveUp(): never {
    logger.error('A database call gave up waiting for a free Postgres connection', {
      waitMs: limitMs,
      poolSize: lanes.length,
    });
    throw new PoolBusyError({ waitMs: limitMs, poolSize: lanes.length });
  }

  function warnSlow(wait: CallWait): void {
    wait.warned = true;
    logger.warn('A database call has waited for a free Postgres connection and is still waiting', {
      waitMs: slowMs,
      poolSize: lanes.length,
    });
  }

  async function waitForLane<T>(pick: () => T | undefined, wait: CallWait): Promise<T> {
    for (;;) {
      const picked = pick();
      if (picked) return picked;
      const waited = performance.now() - wait.since;
      if (waited >= limitMs) giveUp();
      const expired = Promise.withResolvers<void>();
      const limit = setTimeout(expired.resolve, limitMs - waited);
      const slow = wait.warned
        ? undefined
        : setTimeout(() => warnSlow(wait), Math.max(0, slowMs - waited));
      try {
        await Promise.race([vacancy.promise, expired.promise]);
      } finally {
        clearTimeout(limit);
        clearTimeout(slow);
      }
    }
  }

  function takeLane(): Lane | undefined {
    const lane = idleLane();
    if (lane) lane.running = true;
    return lane;
  }

  function claimLane(): Promise<Scope> {
    return waitForLane(() => {
      const lane = idleLane();
      if (!lane) return undefined;
      const scope = rootScope(lane);
      lane.open = scope;
      return scope;
    }, startWait());
  }

  function releaseLane(scope: Scope): void {
    scope.ended = true;
    scope.lane.open = null;
    vacate();
  }

  const control = (lane: Lane, text: string) =>
    tracedStatement(() => {
      noteSent(text);
      return lane.connection.query(text, [], 'object');
    });

  const ended = (scope: Scope) => scope.ended || scope.sealed || scope.root.ended;

  function current(captured: Scope | undefined): Scope | undefined {
    if (outside.getStore()) return undefined;
    return scopes.getStore() ?? captured;
  }

  function refuseRaw(text: string): void {
    const head = statementHead(text);
    if (OPENING.test(head) || TRANSACTION_CONTROL.test(head) || POSTGRES_CONTROL.test(head)) {
      throw new RawTransactionControlError();
    }
    if (hasSecondStatement(text)) throw new MultipleStatementsError();
  }

  function onConnection(lane: Lane, scope: Scope): boolean {
    return lane.open === scope.root && !scope.nested;
  }

  const failed = (scope: Scope) => scope.root.aborted || scope.root.failedDepth !== null;

  async function statement(scope: Scope, text: string, params: unknown[], rowMode: RowMode) {
    try {
      return await scope.root.lane.connection.query(text, params, rowMode);
    } catch (error) {
      scope.root.failedDepth = Math.min(scope.root.failedDepth ?? scope.depth, scope.depth);
      throw error;
    }
  }

  function recovered(child: Scope): void {
    const { root } = child;
    if (root.failedDepth !== null && root.failedDepth >= child.depth) root.failedDepth = null;
  }

  function gated(
    captured: Scope | undefined,
    text: string,
    params: unknown[],
    method: 'all' | 'execute'
  ) {
    return tracedStatement(() => gatedNow(captured, text, params, method));
  }

  async function gatedNow(
    captured: Scope | undefined,
    text: string,
    params: unknown[],
    method: 'all' | 'execute'
  ) {
    const scope = current(captured);
    refuseRaw(text);
    const rowMode = method === 'all' ? 'array' : 'object';
    if (!scope) return { rows: await standalone(text, params, rowMode) };
    for (;;) {
      const lane = await waitForTurn(scope);
      const rows = await serial(lane, () => sendIfTurn(lane, scope, text, params, rowMode));
      if (rows !== RETRY) return { rows };
    }
  }

  async function standalone(text: string, params: unknown[], rowMode: RowMode) {
    const lane = await waitForLane(takeLane, startWait());
    try {
      return await serial(lane, () => {
        noteStatement();
        noteSent(text);
        return lane.connection.query(text, params, rowMode);
      });
    } finally {
      lane.running = false;
      vacate();
    }
  }

  async function waitForTurn(scope: Scope): Promise<Lane> {
    if (ended(scope)) throw lateQuery();
    while (scope.nested) await scope.nested.catch(() => undefined);
    return scope.root.lane;
  }

  async function sendIfTurn(
    lane: Lane,
    scope: Scope,
    text: string,
    params: unknown[],
    rowMode: RowMode
  ): Promise<unknown[] | typeof RETRY> {
    if (ended(scope)) throw lateQuery();
    if (failed(scope)) throw new TransactionRolledBackError();
    if (!onConnection(lane, scope)) return RETRY;
    noteStatement();
    noteSent(text);
    return statement(scope, text, params, rowMode);
  }

  const clientFor =
    (captured: Scope | undefined): Client =>
    (text, params, method) =>
      gated(captured, text, params, method);

  const db = drizzle(clientFor(undefined), { schema });
  type Db = typeof db;
  type Session = { client: Client };
  const baseSession = (db as unknown as { session: Session }).session;
  const scopedSessions = new WeakMap<Scope, Session>();

  function sessionFor(scope: Scope | undefined): Session {
    if (!scope) return baseSession;
    let session = scopedSessions.get(scope);
    if (!session) {
      session = Object.create(baseSession, { client: { value: clientFor(scope) } }) as Session;
      scopedSessions.set(scope, session);
    }
    return session;
  }

  const relational = Object.values((db as unknown as { query: object }).query);
  for (const holder of [db, ...relational]) {
    Object.defineProperty(holder, 'session', {
      configurable: true,
      get: () => sessionFor(outside.getStore() ? undefined : scopes.getStore()),
    });
  }

  async function sealWhenSettled<T>(scope: Scope, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      scope.sealed = true;
    }
  }

  function controlIn(scope: Scope, text: string): Promise<unknown> {
    const { lane } = scope.root;
    return serial(lane, async () => {
      if (scope.root.ended || lane.open !== scope.root) throw lateQuery();
      return control(lane, text);
    });
  }

  function joinOpen<T>(parent: Scope, callback: (tx: Db) => Promise<T>): Promise<T> {
    const run = parent.queue.then(async () => {
      if (ended(parent)) throw lateQuery();
      if (failed(parent)) throw new TransactionRolledBackError();
      const child: Scope = {
        root: parent.root,
        lane: parent.lane,
        depth: parent.depth + 1,
        ended: false,
        sealed: false,
        aborted: false,
        failedDepth: null,
        queue: Promise.resolve(),
        nested: null,
      };
      const name = `vroom_tx_${child.depth}`;
      const rollBack = () =>
        controlIn(child, `ROLLBACK TO SAVEPOINT ${name}`).then(
          () => recovered(child),
          () => {
            child.root.aborted = true;
          }
        );
      const body = (async () => {
        await controlIn(child, `SAVEPOINT ${name}`).catch((error: unknown) => {
          child.root.aborted = true;
          throw error;
        });
        let result: T;
        try {
          result = await scopes.run(child, () => sealWhenSettled(child, () => callback(db)));
        } catch (error) {
          await rollBack();
          throw error;
        }
        if (child.root.failedDepth !== null) {
          await rollBack();
          throw new TransactionRolledBackError();
        }
        await controlIn(child, `RELEASE SAVEPOINT ${name}`).catch((error: unknown) => {
          child.root.aborted = true;
          throw error;
        });
        return result;
      })();
      parent.nested = body;
      return body.finally(() => {
        child.ended = true;
        parent.nested = null;
      });
    });
    parent.queue = run.catch(() => undefined);
    return run;
  }

  function rootScope(lane: Lane): Scope {
    const scope = {
      lane,
      depth: 0,
      ended: false,
      sealed: false,
      aborted: false,
      failedDepth: null,
      queue: Promise.resolve(),
      nested: null,
    } as Omit<Scope, 'root'> as Scope;
    scope.root = scope;
    return scope;
  }

  async function transaction<T>(
    callback: (tx: Db) => Promise<T>,
    config: { mode?: TxMode } = {}
  ): Promise<T> {
    checkTransactionOptions(config);
    const outer = outside.getStore() ? undefined : scopes.getStore();
    if (outer) {
      if (ended(outer)) throw lateQuery();
      return joinOpen(outer, callback);
    }
    const scope = await claimLane();
    const { lane } = scope;
    try {
      const snapshot = config.mode === 'read';
      await serial(lane, () =>
        control(lane, snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
      );
      let result: T;
      try {
        result = await insideAny.run(true, () =>
          outside.exit(() => scopes.run(scope, () => sealWhenSettled(scope, () => callback(db))))
        );
      } catch (error) {
        await serial(lane, () => control(lane, 'ROLLBACK')).catch(() => undefined);
        throw error;
      }
      if (failed(scope)) {
        await serial(lane, () => control(lane, 'ROLLBACK')).catch(() => undefined);
        throw new TransactionRolledBackError();
      }
      await serial(lane, () => control(lane, 'COMMIT'));
      return result;
    } finally {
      releaseLane(scope);
    }
  }

  type Rows = Record<string, unknown>[];
  const dialect = (db as unknown as { dialect: { sqlToQuery(query: SQL): Compiled } }).dialect;
  type Compiled = { sql: string; params: unknown[] };

  function sendTogether({ connection }: Lane, steps: readonly Compiled[]) {
    const texts = ['BEGIN', ...steps.map((step) => step.sql), 'COMMIT'];
    noteSentTogether(texts);
    for (const _ of steps) noteStatement();
    return Promise.allSettled([
      connection.query('BEGIN', [], 'object'),
      ...steps.map((step) => connection.query(step.sql, step.params, 'object')),
      connection.query('COMMIT', [], 'object'),
    ]);
  }

  async function pipeline(lock: SQL, write: SQL): Promise<Rows> {
    if (!outside.getStore() && scopes.getStore()) {
      throw new Error('A pipeline is its own transaction; run it outside one');
    }
    const steps = [lock, write].map((query) => dialect.sqlToQuery(query));
    for (const step of steps) refuseRaw(step.sql);
    const scope = await claimLane();
    const { lane } = scope;
    try {
      const replies = await serial(lane, () => tracedStatement(() => sendTogether(lane, steps)));
      const failure = replies.find((reply) => reply.status === 'rejected');
      if (failure) {
        if (replies.at(-1)?.status === 'rejected') {
          await serial(lane, () => control(lane, 'ROLLBACK')).catch(() => undefined);
        }
        throw failure.reason;
      }
      return (replies[2] as PromiseFulfilledResult<unknown[]>).value as Rows;
    } finally {
      releaseLane(scope);
    }
  }

  function outsideTransaction<T>(fn: () => T | PromiseLike<T>): Promise<T> {
    return insideAny.run(false, () =>
      scopes.exit(() => outside.run(true, () => Promise.resolve().then(fn)))
    );
  }

  Object.assign(db, { transaction, pipeline });
  return {
    db: db as Db & { transaction: typeof transaction; pipeline: typeof pipeline },
    transaction,
    pipeline,
    outsideTransaction,
  };
}

export type AsyncPgDatabase = ReturnType<typeof openAsyncPostgres>['db'];

export function portableDatabase(db: AsyncPgDatabase): AsyncAppDatabase {
  return db as unknown as AsyncAppDatabase;
}
