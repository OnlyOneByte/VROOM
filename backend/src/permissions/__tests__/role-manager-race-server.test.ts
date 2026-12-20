import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { and, eq, isNull } from 'drizzle-orm';
import { appContext } from '../../app-context';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { roleAssignments } from '../../db/schema';
import {
  meetingPoint,
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../test-helpers/postgres-server-app';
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
        const meet = meetingPoint(2);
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
  }
);
