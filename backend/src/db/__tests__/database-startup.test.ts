import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as sessionIds from '../../api/auth/session-id';
import { storedSessionId } from '../../api/auth/session-id';
import * as signupStore from '../../api/signup/store';
import { type AppContext, appContext, installAppContext } from '../../app-context';
import {
  bootDatabase,
  checkDatabaseHealth,
  openPostgresAppContext,
  runMigrations,
} from '../../boot';
import * as grants from '../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../test-helpers/http-client';
import { pgliteConnection } from '../async-postgres';
import * as dbBoot from '../boot';
import { startPostgres } from '../boot';
import { bunSqlStart, databaseTarget, describeDatabase, driverReason } from '../connection';
import { ACTIVE_DIALECT, dialectFromUrl } from '../dialect/active';

const PASSWORD = 's3cretPW';

describe('DATABASE_URL', () => {
  test.each([
    ['./data/vroom.db', './data/vroom.db'],
    ['/app/data/vroom.db', '/app/data/vroom.db'],
    [':memory:', ':memory:'],
    ['C:\\vroom\\vroom.db', 'C:\\vroom\\vroom.db'],
    ['sqlite:./data/vroom.db', './data/vroom.db'],
    ['sqlite:///app/data/vroom.db', '/app/data/vroom.db'],
  ])('%s opens SQLite at %s', (url, path) => {
    expect(databaseTarget(url)).toEqual({ kind: 'sqlite', path });
  });

  test.each([
    'postgres://vroom:pw@db:5432/vroom',
    'postgresql://vroom@db/vroom',
    'POSTGRES://db/vroom',
  ])('%s opens Postgres', (url) => {
    expect(databaseTarget(url)).toEqual({ kind: 'pg', url });
  });

  test.each(['mysql://vroom:pw@db/vroom', 'file:./vroom.db', 'https://db.example/vroom'])(
    '%s is refused, naming only its scheme',
    (url) => {
      expect(() => databaseTarget(url)).toThrow(/unsupported scheme "[a-z]+:"/);
      expect(() => databaseTarget(url.replace('pw', PASSWORD))).not.toThrow(PASSWORD);
    }
  );

  test.each(['postgres:vroom', 'postgres:/db/vroom', 'postgresql:db'])(
    '%s, without the slashes, is refused',
    (url) => {
      expect(() => databaseTarget(url)).toThrow(/but not "postgres(ql)?:\/\/"/);
    }
  );

  test.each([
    './data/vroom.db',
    ':memory:',
    'sqlite:./x.db',
    'postgres://db/vroom',
    'PostgreSQL://db/vroom',
    'postgres:vroom',
    'postgres:/db',
    'mysql://db',
  ])('%s gets the same dialect from the startup check and the active dialect', (url) => {
    let kind: string;
    try {
      kind = databaseTarget(url).kind;
    } catch {
      kind = 'refused';
    }
    expect(kind === 'refused' || kind === dialectFromUrl(url)).toBe(true);
  });

  test.each([
    ['  postgres://db/vroom\n', 'pg'],
    ['\t./data/vroom.db  ', 'sqlite'],
  ])('%p is trimmed before it is read, and both checks agree', (url, kind) => {
    expect(databaseTarget(url).kind).toBe(kind as 'pg' | 'sqlite');
    expect(dialectFromUrl(url)).toBe(kind as 'pg' | 'sqlite');
  });

  test('a padded SQLite path opens the path without the padding', () => {
    expect(databaseTarget('  ./data/vroom.db \n')).toEqual({
      kind: 'sqlite',
      path: './data/vroom.db',
    });
  });

  test('a cause chain that loops back on itself still gives a reason', () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    Object.assign(first, { cause: second });
    expect(['first', 'second']).toContain(driverReason(first));
  });

  test('the reason shown is the driver error under any wrapping, with its code', () => {
    const driver = Object.assign(new Error('Connection closed'), {
      code: 'ERR_POSTGRES_CONNECTION_CLOSED',
    });
    const wrapped = new Error('Failed query: CREATE SCHEMA', {
      cause: new Error('x', { cause: driver }),
    });
    expect(driverReason(wrapped)).toBe('Connection closed (ERR_POSTGRES_CONNECTION_CLOSED)');
    expect(driverReason(new Error('plain'))).toBe('plain');
  });

  test('a Postgres target is described without its user or password', () => {
    const where = describeDatabase(databaseTarget(`postgres://vroom:${PASSWORD}@db.internal/cars`));
    expect(where).toBe('Postgres at db.internal:5432/cars');
  });
});

describe('a Postgres server that cannot be reached', () => {
  test('stops startup quickly, saying where, without the password', async () => {
    const url = `postgres://vroom:${PASSWORD}@127.0.0.1:1/cars`;
    const started = Date.now();
    const failure = await startPostgres(
      bunSqlStart(url),
      describeDatabase(databaseTarget(url)),
      openPostgresAppContext
    )
      .then(() => null)
      .catch((error: unknown) => error as Error);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(failure?.message).toStartWith('Could not connect to Postgres at 127.0.0.1:1/cars: ');
    expect(failure?.message).toContain('(ERR_POSTGRES_');
    expect(failure?.message).not.toContain('Failed query');
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(PASSWORD);
  }, 20_000);
});

describe.skipIf(ACTIVE_DIALECT !== 'pg')('startup on Postgres', () => {
  let client: PGlite | null = null;
  let before: AppContext | null = null;

  afterEach(async () => {
    if (before) installAppContext(before);
    await client?.close();
  });

  test('migrates, opens the app database, seeds the built-in roles and reports healthy', async () => {
    try {
      before = appContext();
    } catch {
      before = null;
    }
    const pglite = new PGlite();
    client = pglite;
    const opened: string[] = [];
    await bootDatabase((url) => {
      opened.push(url);
      return {
        migrate: () =>
          migrate(drizzle(pglite), {
            migrationsFolder: join(import.meta.dir, '../../../drizzle-pg'),
          }),
        connect: async () => pgliteConnection(pglite),
      };
    });
    expect(opened).toEqual(['postgres://pglite.test/vroom']);
    expect(appContext()).not.toBe(before);
    const { rows } = await pglite.query<{ n: number }>('SELECT count(*)::int AS n FROM roles');
    expect(rows[0]?.n).toBeGreaterThan(0);
    expect(await checkDatabaseHealth()).toBe(true);
  });

  test('upgrades a session stored the old way during startup', async () => {
    try {
      before = appContext();
    } catch {
      before = null;
    }
    const pglite = new PGlite();
    client = pglite;
    const old = 'pre-upgrade-boot-session-00000000000002';
    await bootDatabase(() => ({
      migrate: async () => {
        await migrate(drizzle(pglite), {
          migrationsFolder: join(import.meta.dir, '../../../drizzle-pg'),
        });
        await pglite.query(
          "INSERT INTO users (id, email, display_name) VALUES ('boot-user', 'boot@example.com', 'Boot')"
        );
        await pglite.query(
          "INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, 'boot-user', $2)",
          [old, Math.floor(Date.now() / 1000) + 86_400]
        );
      },
      connect: async () => pgliteConnection(pglite),
    }));
    const { rows } = await pglite.query<{ id: string }>(
      "SELECT id FROM sessions WHERE user_id = 'boot-user'"
    );
    expect(rows.map((row) => row.id)).toEqual([storedSessionId(old)]);
    expect((await appContext().lucia.validateSession(old)).user?.id).toBe('boot-user');
  });

  test('refreshes planner statistics for the expense tables after migrating', async () => {
    try {
      before = appContext();
    } catch {
      before = null;
    }
    const pglite = new PGlite();
    client = pglite;
    await runMigrations(() => ({
      migrate: async () => {
        await migrate(drizzle(pglite), {
          migrationsFolder: join(import.meta.dir, '../../../drizzle-pg'),
        });
        await pglite.query(
          "INSERT INTO users (id, email, display_name) VALUES ('stats-user', 's@example.com', 'S')"
        );
        await pglite.query(
          "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('stats-car', 'stats-user', 'Kia', 'Rio', 2020)"
        );
        await pglite.query(
          "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, missed_fillup) VALUES ('stats-e', 'stats-car', 'stats-user', 'fuel', 1600000000, 2500, FALSE)"
        );
      },
      connect: async () => pgliteConnection(pglite),
    }));
    const { rows } = await pglite.query<{ estimate: number }>(
      "SELECT reltuples AS estimate FROM pg_class WHERE relkind = 'r' AND relname = 'expenses'"
    );
    expect(Number(rows[0]?.estimate)).toBe(1);
  });
});

describe('app setup runs after the migrations', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  function recordSteps(steps: string[]) {
    const hash = sessionIds.hashStoredSessionIds;
    const sync = grants.syncBuiltInRoles;
    const choose = signupStore.ensureServerAdmin;
    return [
      spyOn(sessionIds, 'hashStoredSessionIds').mockImplementation(async (db) => {
        steps.push('hash sessions');
        return hash(db);
      }),
      spyOn(grants, 'syncBuiltInRoles').mockImplementation(async (db) => {
        steps.push('sync roles');
        return sync(db);
      }),
      spyOn(signupStore, 'ensureServerAdmin').mockImplementation(async (tx) => {
        steps.push('choose admin');
        return choose(tx);
      }),
    ];
  }

  test('bootDatabase migrates first, then hashes sessions, syncs the roles and picks the admin', async () => {
    const steps: string[] = [];
    const spies = [
      spyOn(dbBoot, 'migrateDatabase').mockImplementation(async () => {
        steps.push('migrate');
        return appContext().asyncDb;
      }),
      ...recordSteps(steps),
    ];
    try {
      await bootDatabase();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(steps).toEqual(['migrate', 'hash sessions', 'sync roles', 'choose admin']);
  });

  test('a failed migration runs none of the app setup', async () => {
    const steps: string[] = [];
    const spies = [
      spyOn(dbBoot, 'migrateDatabase').mockRejectedValue(new Error('migration exploded')),
      ...recordSteps(steps),
    ];
    try {
      await expect(bootDatabase()).rejects.toThrow('migration exploded');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(steps).toEqual([]);
  });

  test('on a migrated database it upgrades old sessions and makes the oldest account admin', async () => {
    const old = 'pre-upgrade-boot-session-00000000000003';
    await ctx.sql.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [
      old,
      ctx.user.id,
      Math.floor(Date.now() / 1000) + 86_400,
    ]);
    const migrated = spyOn(dbBoot, 'migrateDatabase').mockResolvedValue(appContext().asyncDb);
    try {
      await bootDatabase();
    } finally {
      migrated.mockRestore();
    }
    const sessions = await ctx.sql.all<{ id: string }>(
      'SELECT id FROM sessions WHERE user_id = ?',
      [ctx.user.id]
    );
    expect(sessions.map((row) => row.id)).toContain(storedSessionId(old));
    expect(sessions.map((row) => row.id)).not.toContain(old);
    const admins = await ctx.sql.all<{ user_id: string }>(
      'SELECT user_id FROM role_assignments WHERE role_id = ? AND scope_id IS NULL',
      [grants.builtInRoleId('admin')]
    );
    expect(admins.map((row) => row.user_id)).toEqual([ctx.user.id]);
  });

  test('bootDatabase with chooseFirstAdmin off leaves the server without an admin', async () => {
    const migrated = spyOn(dbBoot, 'migrateDatabase').mockResolvedValue(appContext().asyncDb);
    try {
      await bootDatabase(undefined, { chooseFirstAdmin: false });
    } finally {
      migrated.mockRestore();
    }
    const admins = await ctx.sql.all(
      'SELECT user_id FROM role_assignments WHERE role_id = ? AND scope_id IS NULL',
      [grants.builtInRoleId('admin')]
    );
    expect(admins).toEqual([]);
  });
});
