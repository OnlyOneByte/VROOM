import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { DatabaseError } from '../../errors';
import { errorHandler } from '../../middleware/error-handler';
import { logger } from '../../utils/logger';
import { openAsyncPostgres, pgliteConnection } from '../async-postgres';
import { PoolBusyError } from '../handle';

interface ErrorBody {
  success: boolean;
  error: { code: string; message: string; details?: unknown };
}

let clients: PGlite[] = [];

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients = [];
});

function appThatThrows(err: unknown): Hono {
  const app = new Hono();
  app.onError(errorHandler);
  app.get('/boom', () => {
    throw err;
  });
  return app;
}

async function respondTo(err: unknown) {
  const res = await appThatThrows(err).request('/boom');
  return { status: res.status, body: (await res.json()) as ErrorBody };
}

async function busyPoolError(): Promise<unknown> {
  const client = new PGlite();
  clients.push(client);
  const { db } = openAsyncPostgres(pgliteConnection(client), { slowMs: 10, limitMs: 40 });
  const gate = Promise.withResolvers<void>();
  const held = db.transaction(async (tx) => {
    await tx.execute(sql`select 1`);
    await gate.promise;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const caught = await db.execute(sql`select 1`).catch((error: unknown) => error);
  gate.resolve();
  await held;
  return caught;
}

describe('a busy Postgres pool answers 503', () => {
  test('a PoolBusyError thrown by the pool', async () => {
    const quiet = [
      spyOn(logger, 'warn').mockImplementation(() => undefined),
      spyOn(logger, 'error').mockImplementation(() => undefined),
    ];
    try {
      const fromPool = await busyPoolError();
      const { status, body } = await respondTo(fromPool);
      expect(status).toBe(503);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('ServiceUnavailable');
      expect(body.error.details).toBeUndefined();
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
  });

  test('a PoolBusyError wrapped as the cause of a query error', async () => {
    const spy = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const wrapped = new Error('Failed query: select 1', { cause: new PoolBusyError(4, 15_000) });
      expect((await respondTo(wrapped)).status).toBe(503);
    } finally {
      spy.mockRestore();
    }
  });

  test('a PoolBusyError carried by a repository DatabaseError', async () => {
    const spy = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const query = new Error('Failed query', { cause: new PoolBusyError(4, 15_000) });
      const { status, body } = await respondTo(new DatabaseError('Failed to load cars', query));
      expect(status).toBe(503);
      expect(body.error.details).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test('a DatabaseError without a busy pool stays a 500', async () => {
    const spy = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const { status } = await respondTo(new DatabaseError('Failed to create insurance policy'));
      expect(status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });
});
