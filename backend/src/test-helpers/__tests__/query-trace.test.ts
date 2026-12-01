import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { openAsyncPostgres, pgliteConnection } from '../../db/async-postgres';
import { openAsyncDatabase } from '../../db/async-sqlite';
import { traceRequest } from '../query-trace';

type Run = (query: ReturnType<typeof sql>) => Promise<unknown>;

function handler(run: Run): () => Promise<Response> {
  return async () => {
    await run(sql`select 1 as awaited`);
    void run(sql`select 2 as detached`).then(() => run(sql`select 3 as detached`));
    return new Response('ok');
  };
}

describe('traceRequest', () => {
  test('on SQLite, splits awaited statements from work the request did not await', async () => {
    const { db } = openAsyncDatabase(new Database(':memory:'));
    const trace = await traceRequest(
      handler((query) => db.all(query)),
      false
    );
    expect(trace.sql).toEqual(['select 1 as awaited']);
    expect(trace.detachedSql).toEqual(['select 2 as detached', 'select 3 as detached']);
    expect([trace.roundTrips, trace.detached, trace.status]).toEqual([1, 2, 200]);
  });

  test('on Postgres, splits the same way', async () => {
    const client = new PGlite();
    try {
      const { db } = openAsyncPostgres(pgliteConnection(client));
      const trace = await traceRequest(
        handler((query) => db.execute(query)),
        false
      );
      expect(trace.sql).toEqual(['select 1 as awaited']);
      expect(trace.detachedSql).toEqual(['select 2 as detached', 'select 3 as detached']);
      expect([trace.roundTrips, trace.detached]).toEqual([1, 2]);
    } finally {
      await client.close();
    }
  });

  test('a warm-up call and its detached work stay out of the measured call', async () => {
    const { db } = openAsyncDatabase(new Database(':memory:'));
    const trace = await traceRequest(
      handler((query) => db.all(query)),
      true
    );
    expect([trace.roundTrips, trace.detached]).toEqual([1, 2]);
  });
});
