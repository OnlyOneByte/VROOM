import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 40_000;
const USER = 'merge-owner';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a backup settings merge that overlaps a provider removal on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn(USER);
      await repos().preferences.getOrCreate(USER);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function deadlocks(): Promise<number> {
      const [row] = await server.query<{ n: number }>(
        'select deadlocks::int as n from pg_stat_database where datname = current_database()'
      );
      return row?.n ?? -1;
    }

    async function provider(): Promise<string> {
      round++;
      const id = `merge-drive-${round}`;
      await server.query(
        "insert into user_providers (id, user_id, domain, provider_type, display_name, credentials) values (?, ?, 'storage', 'google-drive', 'Drive', 'sealed')",
        [id, USER]
      );
      await server.query('update user_preferences set backup_config = ?::jsonb where user_id = ?', [
        JSON.stringify({ providers: { [id]: { enabled: true } } }),
        USER,
      ]);
      return id;
    }

    async function keptProviders(): Promise<string[]> {
      const [row] = await server.query<{ config: string | null }>(
        "select backup_config #>> '{}' as config from user_preferences where user_id = ?",
        [USER]
      );
      const config = JSON.parse(row?.config ?? '{}') as { providers?: Record<string, unknown> };
      return Object.keys(config.providers ?? {});
    }

    const merging = (id: string) => () =>
      repos()
        .preferences.mergeLiveBackupProviders(USER, { [id]: { enabled: false } })
        .then(
          () => 'merged',
          (error: unknown) => String(error)
        );

    const removing = (id: string) => () =>
      owner('DELETE', `/api/v1/providers/${id}?force=true`).then((r) => String(r.status));

    test(
      'a merge that starts while the provider is being removed waits and keeps nothing of it',
      async () => {
        const id = await provider();
        const before = await deadlocks();
        const outcomes = await server.whileHolding(
          'select 1 from user_providers where id = ? for key share',
          [id],
          [removing(id), merging(id)],
          150
        );
        expect(outcomes).toEqual(['204', 'merged']);
        expect(await deadlocks()).toBe(before);
        expect(await keptProviders()).not.toContain(id);
      },
      TIMEOUT_MS
    );

    test(
      'a removal that starts during a merge waits for it and then clears the provider',
      async () => {
        const id = await provider();
        const before = await deadlocks();
        const outcomes = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [USER],
          [merging(id), removing(id)],
          150
        );
        expect(outcomes).toEqual(['merged', '204']);
        expect(await deadlocks()).toBe(before);
        expect(await keptProviders()).not.toContain(id);
      },
      TIMEOUT_MS
    );

    test(
      'a merge that waited out a rewrite of the preferences row still finishes with a removal',
      async () => {
        const [first, second] = [await provider(), await provider()];
        await server.query(
          'update user_preferences set backup_config = ?::jsonb where user_id = ?',
          [
            JSON.stringify({
              providers: { [first]: { enabled: true }, [second]: { enabled: true } },
            }),
            USER,
          ]
        );
        const [row] = await server.query<{ db: string }>('select current_database() as db');
        const url = new URL(SERVER_URL ?? '');
        url.pathname = `/${row?.db}`;
        const side = new Bun.SQL(url.toString(), { max: 2 });
        try {
          const before = await deadlocks();
          const rewrite = await side.reserve();
          const hold = await side.reserve();
          await rewrite.unsafe('BEGIN');
          await rewrite.unsafe(
            'with gone as (delete from user_preferences where user_id = $1 returning *) insert into user_preferences select * from gone',
            [USER]
          );
          await hold.unsafe('BEGIN');
          await hold.unsafe('select 1 from user_providers where id = $1 for update', [second]);
          const merge = repos()
            .preferences.mergeLiveBackupProviders(USER, {
              [first]: { enabled: false },
              [second]: { enabled: false },
            })
            .then(
              () => 'merged',
              (error: unknown) => String(error)
            );
          await Bun.sleep(200);
          await rewrite.unsafe('COMMIT');
          rewrite.release();
          await Bun.sleep(200);
          const removal = removing(first)();
          await Bun.sleep(400);
          await hold.unsafe('COMMIT');
          hold.release();
          expect(await Promise.all([merge, removal])).toEqual(['merged', '204']);
          expect(await deadlocks()).toBe(before);
        } finally {
          await side.close();
        }
      },
      TIMEOUT_MS
    );
  }
);
