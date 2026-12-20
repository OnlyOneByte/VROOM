import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { users } from '../../../db/schema';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import {
  meetingPoint,
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { becomesFirstAdmin, markAdminAssigned } from '../store';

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
        const meet = meetingPoint(2);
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
