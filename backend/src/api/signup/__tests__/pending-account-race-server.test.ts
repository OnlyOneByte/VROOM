import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'decisions on a waiting account that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let admin: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      admin = await server.signIn('pending-admin', 'admin');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function waitingAccount(): Promise<string> {
      const id = `waiting-${++round}`;
      await server.query(
        'insert into users (id, email, display_name, pending_approval_at) values (?, ?, ?, ?)',
        [id, `${id}@vroom.test`, id, Date.now()]
      );
      return id;
    }

    async function decisions(id: string): Promise<number> {
      const rows = await server.query<{ n: number }>(
        "select count(*)::int as n from audit_events where target_id = ? and action like 'account.%'",
        [id]
      );
      return rows[0]?.n ?? -1;
    }

    const approve = (id: string) => () =>
      admin('POST', `/api/v1/admin/pending-accounts/${id}/approve`).then((r) => r.status);
    const reject = (id: string) => () =>
      admin('DELETE', `/api/v1/admin/pending-accounts/${id}`).then((r) => r.status);

    test(
      'approve and reject at once: one decision lands, the other is refused',
      async () => {
        const id = await waitingAccount();
        const statuses = await server.raceOn('users', id, [approve(id), reject(id)]);
        expect([...statuses].sort()).toEqual([200, 409]);
        expect(await decisions(id)).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      'two approvals at once: one lands, the other is refused',
      async () => {
        const id = await waitingAccount();
        const statuses = await server.raceOn('users', id, [approve(id), approve(id)]);
        expect([...statuses].sort()).toEqual([200, 409]);
        expect(await decisions(id)).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
