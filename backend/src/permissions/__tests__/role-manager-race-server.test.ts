import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { and, eq, isNull } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { roleAssignments } from '../../db/schema';
import { openServerApp, SERVER_URL, type ServerApp } from '../../test-helpers/postgres-server-app';
import * as roleManagers from '../role-managers';
import { keepingARoleManager } from '../role-managers';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'role-manager changes that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
      await server.signIn('admin-a', 'admin');
      await server.signIn('admin-b', 'admin');
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'two removals of each other at once leave someone who can manage roles',
      async () => {
        const meet = server.meetingPoint(2);
        const removeServerRoles = (userId: string) =>
          keepingARoleManager(appContext().asyncDb, async (tx) => {
            await meet();
            await tx
              .delete(roleAssignments)
              .where(and(eq(roleAssignments.userId, userId), isNull(roleAssignments.scopeId)));
          });
        const results = await Promise.allSettled([
          removeServerRoles('admin-b'),
          removeServerRoles('admin-a'),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        const left = await server.query(
          "select 1 from role_assignments where user_id in ('admin-a', 'admin-b') and scope_id is null"
        );
        expect(left).toHaveLength(1);
      },
      TIMEOUT_MS
    );

    test(
      'two admins turning each other off at once leave one of them on',
      async () => {
        const first = await server.signIn('admin-c', 'admin');
        const second = await server.signIn('admin-d', 'admin');
        const meet = server.meetingPoint(2);
        const unspied = roleManagers.keepingARoleManager;
        let holders = 0;
        const meetingAtTheGuard = spyOn(roleManagers, 'keepingARoleManager').mockImplementation(
          async (db, change, refusal) => {
            await meet();
            return unspied(
              db,
              async (tx) => {
                if (holders++ === 0) await server.untilBlocked(1);
                return change(tx);
              },
              refusal
            );
          }
        );
        try {
          const responses = await Promise.all([
            first('POST', '/api/v1/admin/users/admin-d/disable'),
            second('POST', '/api/v1/admin/users/admin-c/disable'),
          ]);
          expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
        } finally {
          meetingAtTheGuard.mockRestore();
        }
        const enabled = await server.query(
          "select 1 from users where id in ('admin-c', 'admin-d') and disabled_at is null"
        );
        expect(enabled).toHaveLength(1);
      },
      TIMEOUT_MS
    );
  }
);
