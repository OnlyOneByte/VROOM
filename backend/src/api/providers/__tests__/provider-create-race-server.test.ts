import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { insertProvider } from '../create-provider';

const TIMEOUT_MS = 30_000;

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'provider creates that overlap on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function person(): Promise<string> {
      const id = `provider-owner-${++round}`;
      await server.signIn(id);
      await repos().preferences.getOrCreate(id);
      return id;
    }

    const drive = (userId: string, accountEmail: string) => () =>
      insertProvider({
        id: crypto.randomUUID(),
        userId,
        domain: 'storage',
        providerType: 'google-drive',
        displayName: accountEmail,
        credentials: 'sealed',
        config: { accountEmail },
        status: 'active',
      }).then(
        (row) => row.id,
        (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
      );

    test(
      'the same account added twice at once: one lands, the other is refused',
      async () => {
        const userId = await person();
        const outcomes = await server.whileHolding(
          'select 1 from users where id = ? for update',
          [userId],
          [drive(userId, 'same@vroom.test'), drive(userId, 'same@vroom.test')],
          100
        );
        expect(outcomes.filter((o) => o === 'refused').length).toBe(1);
        const rows = await server.query('select id from user_providers where user_id = ?', [
          userId,
        ]);
        expect(rows.length).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      'two storage providers added at once both get photo settings',
      async () => {
        const userId = await person();
        const ids = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [userId],
          [drive(userId, 'one@vroom.test'), drive(userId, 'two@vroom.test')],
          100
        );
        const prefs = await repos().preferences.getOrCreate(userId);
        const configured = Object.keys(prefs.storageConfig?.providerCategories ?? {});
        expect(configured.sort()).toEqual([...ids].sort());
      },
      TIMEOUT_MS
    );
  }
);
