import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { users } from '../../../db/schema';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import {
  becomesFirstAdmin,
  confirmListedAdminOnSignIn,
  ensureServerAdmin,
  markAdminAssigned,
} from '../store';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'first sign-ups that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'two sign-ups on an empty server at once make one admin',
      async () => {
        const meet = server.meetingPoint(2);
        const signUp = (id: string) =>
          appContext().asyncDb.transaction(async (tx) => {
            const firstAdmin = await becomesFirstAdmin(tx, `${id}@vroom.test`);
            await meet();
            await tx.insert(users).values({ id, email: `${id}@vroom.test`, displayName: id });
            await assignServerRole(tx, id, 'member');
            if (!firstAdmin) return;
            await assignServerRole(tx, id, 'admin');
            await markAdminAssigned(tx);
          });
        await Promise.all([signUp('first-a'), signUp('first-b')]);
        const admins = await server.query<{ n: number }>(
          'select count(*)::int as n from role_assignments where role_id = ? and scope_id is null',
          [builtInRoleId('admin')]
        );
        expect(admins[0]?.n).toBe(1);
      },
      TIMEOUT_MS
    );
  }
);

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'first-admin decisions at startup and sign-in that overlap on a pooled Postgres server',
  () => {
    const settingsRow = 'select 1 from server_settings where id = 1 for update';

    async function freshServer(userIds: string[]): Promise<ServerApp> {
      const server = await openServerApp();
      for (const id of userIds) {
        await server.query('insert into users (id, email, display_name) values (?, ?, ?)', [
          id,
          `${id}@vroom.test`,
          id,
        ]);
      }
      return server;
    }

    async function firstAdmins(server: ServerApp) {
      const admins = await server.query<{ n: number }>(
        'select count(*)::int as n from role_assignments where role_id = ? and scope_id is null',
        [builtInRoleId('admin')]
      );
      const audits = await server.query<{ n: number }>(
        "select count(*)::int as n from audit_events where action = 'admin.first_assigned'"
      );
      return { admins: admins[0]?.n, audits: audits[0]?.n };
    }

    test(
      'two startup checks at once pick one first admin',
      async () => {
        const server = await freshServer(['startup-user']);
        try {
          const start = () => appContext().asyncDb.transaction((tx) => ensureServerAdmin(tx));
          const picked = await server.whileHolding(settingsRow, [], [start, start], 0, 1);
          expect([...picked].sort()).toEqual([null, 'startup-user'].sort());
          expect(await firstAdmins(server)).toEqual({ admins: 1, audits: 1 });
        } finally {
          await server.close();
        }
      },
      TIMEOUT_MS
    );

    test(
      'two listed admins signing in at once: one becomes the first admin',
      async () => {
        const config = CONFIG as { adminEmails: string[] };
        const saved = config.adminEmails;
        config.adminEmails = ['listed-a@vroom.test', 'listed-b@vroom.test'];
        const server = await freshServer(['listed-a', 'listed-b']);
        try {
          const signIn = (id: string) => () =>
            appContext().asyncDb.transaction((tx) =>
              confirmListedAdminOnSignIn(tx, id, `${id}@vroom.test`)
            );
          const confirmed = await server.whileHolding(
            settingsRow,
            [],
            [signIn('listed-a'), signIn('listed-b')],
            0,
            1
          );
          expect([...confirmed].sort()).toEqual([false, true]);
          expect(await firstAdmins(server)).toEqual({ admins: 1, audits: 1 });
        } finally {
          config.adminEmails = saved;
          await server.close();
        }
      },
      TIMEOUT_MS
    );
  }
);
