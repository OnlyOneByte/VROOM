import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { consumeInvite } from '../store';

const TIMEOUT_MS = 30_000;
const ADMIN = 'invite-admin';
const DAY_MS = 24 * 60 * 60 * 1000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'server invite changes that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let admin: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      admin = await server.signIn(ADMIN, 'admin');
      await server.signIn('invite-joiner');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function openInvite(): Promise<string> {
      const id = `invite-${++round}`;
      await server.query(
        'insert into server_invites (id, email, created_by, created_at, expires_at) values (?, ?, ?, ?, ?)',
        [id, `${id}@vroom.test`, ADMIN, Date.now(), Date.now() + DAY_MS]
      );
      return id;
    }

    async function invite(id: string) {
      const [row] = await server.query<{ used: unknown; revoked: unknown }>(
        'select used_at as used, revoked_at as revoked from server_invites where id = ?',
        [id]
      );
      return { used: row?.used != null, revoked: row?.revoked != null };
    }

    test(
      'a revoke that waits on a sign-up using the invite is refused',
      async () => {
        const id = await openInvite();
        const [status] = await server.whileHolding(
          "update server_invites set used_at = ?, used_by = 'invite-joiner' where id = ?",
          [Date.now(), id],
          [() => admin('DELETE', `/api/v1/admin/invites/${id}`).then((r) => r.status)]
        );
        expect(status).toBe(409);
        expect(await invite(id)).toEqual({ used: true, revoked: false });
      },
      TIMEOUT_MS
    );

    test(
      'a sign-up that waits on a revoke of its invite is refused',
      async () => {
        const id = await openInvite();
        const [outcome] = await server.whileHolding(
          'update server_invites set revoked_at = ? where id = ?',
          [Date.now(), id],
          [
            () =>
              appContext()
                .asyncDb.transaction((tx) => consumeInvite(tx, id, 'invite-joiner', new Date()))
                .then(
                  () => 'used',
                  (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
                ),
          ]
        );
        expect(outcome).toBe('refused');
        expect(await invite(id)).toEqual({ used: false, revoked: true });
      },
      TIMEOUT_MS
    );

    test(
      'two invites for one email at once: one is made, the other is refused',
      async () => {
        const email = 'twice@vroom.test';
        const create = () =>
          admin('POST', '/api/v1/admin/invites', { email }).then((r) => r.status);
        const statuses = await server.whileHolding(
          'select 1 from users where id = ? for update',
          [ADMIN],
          [create, create],
          100
        );
        expect([...statuses].sort()).toEqual([201, 409]);
        const rows = await server.query('select id from server_invites where email = ?', [email]);
        expect(rows.length).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);
