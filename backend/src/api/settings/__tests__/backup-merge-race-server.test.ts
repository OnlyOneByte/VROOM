import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const USER = 'merge-owner';
const PROVIDER = 'merge-drive';
const STAGGER_MS = 50;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a backup settings merge that overlaps a provider removal on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
      await server.signIn(USER);
      await repos().preferences.getOrCreate(USER);
      await server.query(
        "insert into user_providers (id, user_id, domain, provider_type, display_name, credentials) values (?, ?, 'storage', 'google-drive', 'Drive', 'sealed')",
        [PROVIDER, USER]
      );
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'a removal of the provider waits until the merge that kept it has landed',
      async () => {
        const merge = () =>
          repos()
            .preferences.mergeLiveBackupProviders(USER, { [PROVIDER]: { enabled: true } })
            .then((prefs) => (prefs ? 'merged' : 'skipped'));
        const remove = async () => {
          await Bun.sleep(STAGGER_MS);
          return server
            .query(
              `select set_config('lock_timeout', '100ms', true); delete from user_providers where id = '${PROVIDER}'`
            )
            .then(
              () => 'removed',
              () => 'waited'
            );
        };
        const outcomes = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [USER],
          [merge, remove]
        );
        expect(outcomes).toEqual(['merged', 'waited']);
        const rows = await server.query('select id from user_providers where id = ?', [PROVIDER]);
        expect(rows.length).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
