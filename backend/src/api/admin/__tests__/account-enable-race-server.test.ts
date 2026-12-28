import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const TARGET = 'enable-target';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'account switches that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let admin: Awaited<ReturnType<ServerApp['signIn']>>;

    beforeAll(async () => {
      server = await openServerApp();
      admin = await server.signIn('enable-admin', 'admin');
      await server.signIn(TARGET);
      await server.query('update users set disabled_at = ? where id = ?', [Date.now(), TARGET]);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'two turn-ons at once: both answer, the change is recorded once',
      async () => {
        const enable = () =>
          admin('POST', `/api/v1/admin/users/${TARGET}/enable`).then((r) => r.status);
        const statuses = await server.raceOn('users', TARGET, [enable, enable]);
        expect(statuses).toEqual([200, 200]);
        const rows = await server.query(
          "select id from audit_events where target_id = ? and action = 'account.enabled'",
          [TARGET]
        );
        expect(rows.length).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
