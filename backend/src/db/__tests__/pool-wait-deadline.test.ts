import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { InsurancePolicyRepository } from '../../api/insurance/repository';
import { errorHandler } from '../../middleware/error-handler';
import { logger } from '../../utils/logger';
import {
  CONNECTION_WAIT_LIMIT_MS,
  openAsyncPostgres,
  type PgConnection,
  SLOW_CONNECTION_WAIT_MS,
} from '../async-postgres';
import type { AppDb } from '../handle';
import { PoolBusyError, poolBusyCause } from '../pool-busy';

interface HeldStatement {
  text: string;
  finish: () => void;
}

function controlledConnection(holds: RegExp) {
  const held: HeldStatement[] = [];
  const sent: string[] = [];
  const connection: PgConnection = {
    query(text) {
      sent.push(text);
      if (!holds.test(text)) return Promise.resolve([]);
      const reply = Promise.withResolvers<unknown[]>();
      held.push({ text, finish: () => reply.resolve([]) });
      return reply.promise;
    },
  };
  return { connection, held, sent };
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await flush();
}

function outcome(promise: Promise<unknown>) {
  const state: { settled: boolean; error?: unknown } = { settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    }
  );
  return state;
}

let warn: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;

beforeEach(() => {
  jest.useFakeTimers();
  warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
  error = spyOn(logger, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  warn.mockRestore();
  error.mockRestore();
});

describe('the wait for a free Postgres connection, at the production limits', () => {
  test('the limits are a 1 s warning and a 15 s give-up', () => {
    expect(SLOW_CONNECTION_WAIT_MS).toBe(1000);
    expect(CONNECTION_WAIT_LIMIT_MS).toBe(15_000);
  });

  test('a transaction queued behind a running standalone statement warns at 1 s and gives up at 15 s', async () => {
    const { connection, held, sent } = controlledConnection(/^select 'slow'/);
    const { db } = openAsyncPostgres(connection);
    const slow = Promise.resolve(db.execute(sql`select 'slow'`));
    await flush();
    expect(held).toHaveLength(1);
    const waiting = outcome(db.transaction(async (tx) => tx.execute(sql`select 'inside'`)));
    await flush();
    await advance(SLOW_CONNECTION_WAIT_MS - 1);
    expect(warn).not.toHaveBeenCalled();
    await advance(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toEqual({ waitMs: 1000, poolSize: 1 });
    await advance(CONNECTION_WAIT_LIMIT_MS - SLOW_CONNECTION_WAIT_MS - 1);
    expect(waiting.settled).toBe(false);
    await advance(1);
    expect(waiting.settled).toBe(true);
    expect(poolBusyCause(waiting.error)).toBeInstanceOf(PoolBusyError);
    expect(sent).not.toContain('BEGIN');
    held[0]?.finish();
    await slow;
    await db.transaction(async (tx) => tx.execute(sql`select 'after'`));
    expect(sent).toContain('BEGIN');
  });

  test('a standalone statement queued behind another gets the same deadline', async () => {
    const { connection, held, sent } = controlledConnection(/^select 'slow'/);
    const { db } = openAsyncPostgres(connection);
    const slow = Promise.resolve(db.execute(sql`select 'slow'`));
    await flush();
    const waiting = outcome(Promise.resolve(db.execute(sql`select 'next'`)));
    await flush();
    await advance(SLOW_CONNECTION_WAIT_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    await advance(CONNECTION_WAIT_LIMIT_MS - SLOW_CONNECTION_WAIT_MS);
    expect(poolBusyCause(waiting.error)).toBeInstanceOf(PoolBusyError);
    expect(error).toHaveBeenCalledTimes(1);
    expect(sent).not.toContain("select 'next'");
    held[0]?.finish();
    await slow;
  });

  test('a waiter that loses a freed connection keeps its first deadline', async () => {
    const { connection, held } = controlledConnection(/^select 'slow'/);
    const { db } = openAsyncPostgres(connection);
    const first = Promise.resolve(db.execute(sql`select 'slow' as first`));
    await flush();
    const taker = db.transaction(async (tx) => tx.execute(sql`select 'slow' as taker`));
    await flush();
    await advance(10);
    const loser = outcome(Promise.resolve(db.execute(sql`select 'loser'`)));
    await flush();
    await advance(10_000);
    held[0]?.finish();
    await first;
    await flush();
    expect(held).toHaveLength(2);
    expect(loser.settled).toBe(false);
    await advance(CONNECTION_WAIT_LIMIT_MS - 10_000 - 1);
    expect(loser.settled).toBe(false);
    await advance(1);
    expect(poolBusyCause(loser.error)).toBeInstanceOf(PoolBusyError);
    expect(warn).toHaveBeenCalledTimes(2);
    held[1]?.finish();
    await taker;
  });

  test('a waiter that resumes past its deadline gives up even though the connection is free by then', async () => {
    const { connection, held, sent } = controlledConnection(/^select 'slow'/);
    const { db } = openAsyncPostgres(connection);
    const slow = Promise.resolve(db.execute(sql`select 'slow'`));
    await flush();
    const late = outcome(Promise.resolve(db.execute(sql`select 'late'`)));
    await flush();
    await advance(SLOW_CONNECTION_WAIT_MS);
    const resumedAt = performance.now() + CONNECTION_WAIT_LIMIT_MS;
    const delayedLoop = spyOn(performance, 'now').mockImplementation(() => resumedAt);
    try {
      held[0]?.finish();
      await slow;
      await flush();
    } finally {
      delayedLoop.mockRestore();
    }
    expect(late.settled).toBe(true);
    expect(poolBusyCause(late.error)).toBeInstanceOf(PoolBusyError);
    expect(sent).not.toContain("select 'late'");
    await db.execute(sql`select 'after'`);
    expect(sent).toContain("select 'after'");
  });

  test('a pool timeout inside a repository answers 503 at the API boundary', async () => {
    const { connection, held } = controlledConnection(/^select 'slow'/);
    const { db } = openAsyncPostgres(connection);
    const slow = Promise.resolve(db.execute(sql`select 'slow'`));
    await flush();
    const policies = new InsurancePolicyRepository(db as unknown as AppDb);
    const app = new Hono();
    app.onError(errorHandler);
    app.put('/policy', async (c) => {
      await policies.update('policy-1', { company: 'Acme' }, 'user-1');
      return c.json({ ok: true });
    });
    const response = app.request('/policy', { method: 'PUT' });
    await advance(CONNECTION_WAIT_LIMIT_MS);
    const answered = await response;
    expect(answered.status).toBe(503);
    expect(((await answered.json()) as { error: { code: string } }).error.code).toBe(
      'DatabaseBusyError'
    );
    held[0]?.finish();
    await slow;
  });
});
