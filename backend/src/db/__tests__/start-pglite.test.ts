import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import {
  dataDirTemplate,
  freshPglite,
  migratedPglite,
  STARTUP_ATTEMPTS,
  startPglite,
} from './start-pglite';

const crash = () => new WebAssembly.RuntimeError('access to a null reference');

function engines(failures: Error[]) {
  const made: { closed: boolean; waitReady: Promise<void>; close: () => Promise<void> }[] = [];
  const create = () => {
    const error = failures[made.length];
    const engine = {
      closed: false,
      waitReady: error ? Promise.reject(error) : Promise.resolve(),
      close: async () => {
        engine.closed = true;
      },
    };
    made.push(engine);
    return engine;
  };
  return { create, made };
}

describe('startPglite', () => {
  test('closes a crashed engine, records the retry, then starts a new one', async () => {
    const attempt = engines([crash()]);
    const retries: number[] = [];
    const started = await startPglite(attempt.create, (n) => retries.push(n));
    expect(started).toBe(attempt.made[1]);
    expect(attempt.made.map((e) => e.closed)).toEqual([true, false]);
    expect(retries).toEqual([1]);
  });

  test(`records each retry as it happens and gives up after ${STARTUP_ATTEMPTS} crashes`, async () => {
    const attempt = engines(Array.from({ length: STARTUP_ATTEMPTS }, crash));
    const retries: number[] = [];
    await expect(startPglite(attempt.create, (n) => retries.push(n))).rejects.toThrow(
      'access to a null reference'
    );
    expect(retries).toEqual([1, 2]);
    expect(attempt.made.every((e) => e.closed)).toBe(true);
  });

  test('does not retry a different WASM error', async () => {
    const attempt = engines([new WebAssembly.RuntimeError('unreachable')]);
    await expect(startPglite(attempt.create)).rejects.toThrow('unreachable');
    expect(attempt.made).toHaveLength(1);
    expect(attempt.made[0]?.closed).toBe(true);
  });

  test('does not retry any other startup error', async () => {
    const attempt = engines([new Error('could not create data directory')]);
    await expect(startPglite(attempt.create)).rejects.toThrow('could not create data directory');
    expect(attempt.made).toHaveLength(1);
  });

  test('a close that hangs does not stop the retry', async () => {
    let made = 0;
    const create = () => {
      made++;
      return {
        waitReady: made === 1 ? Promise.reject(crash()) : Promise.resolve(),
        close: () => new Promise<void>(() => {}),
      };
    };
    await startPglite(create);
    expect(made).toBe(2);
  });
});

const MIGRATIONS = join(import.meta.dir, '../../../drizzle-pg');

const CATALOG = [
  "SELECT table_schema || '.' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') AS x FROM information_schema.columns WHERE table_schema IN ('public', 'drizzle')",
  "SELECT schemaname || ' ' || indexdef AS x FROM pg_indexes WHERE schemaname IN ('public', 'drizzle')",
  "SELECT conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) AS x FROM pg_constraint WHERE connamespace IN ('public'::regnamespace, 'drizzle'::regnamespace)",
  "SELECT sequence_schema || '.' || sequence_name AS x FROM information_schema.sequences",
  "SELECT tgrelid::regclass::text || ' ' || tgname AS x FROM pg_trigger WHERE NOT tgisinternal",
  "SELECT n.nspname || '.' || p.proname AS x FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'drizzle')",
];

async function contents(client: PGlite): Promise<string[]> {
  const catalog = await Promise.all(CATALOG.map((q) => client.query<{ x: string }>(q)));
  const tables = await client.query<{ name: string }>(
    "SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema IN ('public', 'drizzle') AND table_type = 'BASE TABLE'"
  );
  const rows = await Promise.all(
    tables.rows.map((t) =>
      client.query<{ x: string }>(`SELECT '${t.name} ' || to_jsonb(r)::text AS x FROM ${t.name} r`)
    )
  );
  return [...catalog, ...rows].flatMap((r) => r.rows.map((row) => row.x)).sort();
}

async function publicTables(client: PGlite): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"
  );
  return rows.map((row) => row.name);
}

describe('PGlite clones', () => {
  test('a fresh clone is empty and does not share writes with another clone', async () => {
    const first = await freshPglite();
    const second = await freshPglite();
    try {
      expect(await publicTables(first)).toEqual([]);
      await first.exec('CREATE TABLE only_here (id text)');
      expect(await publicTables(first)).toEqual(['only_here']);
      expect(await publicTables(second)).toEqual([]);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  test('a migrated clone matches a database migrated now, and does not share writes', async () => {
    const migratedNow = await startPglite();
    const first = await migratedPglite();
    const second = await migratedPglite();
    try {
      await migrate(drizzle(migratedNow), { migrationsFolder: MIGRATIONS });
      const want = await contents(migratedNow);
      expect(want.some((line) => line.startsWith('drizzle.__drizzle_migrations '))).toBe(true);
      expect(await contents(first)).toEqual(want);
      await first.exec("INSERT INTO users (id, email, display_name) VALUES ('u', 'u@x.test', 'U')");
      expect((await second.query('SELECT id FROM users')).rows).toEqual([]);
    } finally {
      await Promise.all([migratedNow.close(), first.close(), second.close()]);
    }
  });

  test('a template that failed to build is built again on the next call', async () => {
    let builds = 0;
    const template = dataDirTemplate(async () => {
      builds++;
      if (builds === 1) throw new Error('first build fails');
    });
    await expect(template()).rejects.toThrow('first build fails');
    const dump = await template();
    expect(await template()).toBe(dump);
    expect(builds).toBe(2);
  });
});
