import type { Hono } from 'hono';
import { type SqlParam, positionalPlaceholders } from './test-sql';

export const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const POOL_SIZE = 4;
const LINE_UP_MS = 300;

type Request = (method: string, path: string, body?: unknown) => Promise<Response>;

export interface ServerApp {
  app: Hono;
  query<T = Record<string, unknown>>(text: string, params?: readonly SqlParam[]): Promise<T[]>;
  signIn(id: string): Promise<Request>;
  raceOn<T>(table: string, id: string, runs: readonly (() => Promise<T>)[]): Promise<T[]>;
  close(): Promise<void>;
}

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openServerApp(): Promise<ServerApp> {
  const base = SERVER_URL ?? '';
  const name = `vroom_race_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = new Bun.SQL(base, { max: 1 });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = databaseUrl(base, name);
  const { bunSqlStart } = await import('../db/connection');
  await bunSqlStart(url, 1).migrate();
  const { openAsyncPostgres } = await import('../db/async-postgres');
  const { createPostgresAppContext, installAppContext, appContext } = await import(
    '../app-context'
  );
  installAppContext(
    createPostgresAppContext(openAsyncPostgres(await bunSqlStart(url, POOL_SIZE).connect()).db)
  );
  const { app } = await import('../app');
  const schema = await import('../db/schema');
  const { assignServerRole, syncBuiltInRoles } = await import('../permissions/grants');
  const db = appContext().asyncDb;
  await syncBuiltInRoles(db);
  await db
    .insert(schema.serverSettings)
    .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
    .onConflictDoNothing();

  const side = new Bun.SQL(url, { max: 2 });
  const query = async <T>(text: string, params: readonly SqlParam[] = []) =>
    (await side.unsafe(positionalPlaceholders(text), [...params])) as T[];

  async function signIn(id: string): Promise<Request> {
    await db.insert(schema.users).values({ id, email: `${id}@vroom.test`, displayName: id });
    await assignServerRole(db, id, 'member');
    const session = await appContext().lucia.createSession(id, {});
    const cookie = appContext().lucia.createSessionCookie(session.id);
    const headers: Record<string, string> = {
      'Sec-Fetch-Site': 'same-origin',
      Cookie: `${cookie.name}=${cookie.value}`,
    };
    return (method, path, body) =>
      app.request(path, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
  }

  async function raceOn<T>(table: string, id: string, runs: readonly (() => Promise<T>)[]) {
    const holder = await side.reserve();
    await holder.unsafe('BEGIN');
    await holder.unsafe(`select 1 from "${table}" where id = $1 for update`, [id]);
    const results = runs.map((run) => run());
    await sleep(LINE_UP_MS);
    await holder.unsafe('COMMIT');
    holder.release();
    return Promise.all(results);
  }

  return {
    app,
    query,
    signIn,
    raceOn,
    async close() {
      await side.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    },
  };
}
