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

    const webdav = (userId: string) => () =>
      insertProvider({
        id: crypto.randomUUID(),
        userId,
        domain: 'storage',
        providerType: 'webdav',
        displayName: 'NAS',
        credentials: 'sealed',
        config: { url: 'https://nas.example.test/dav' },
        status: 'active',
      }).then(
        (row) => row.id,
        (error: unknown) => String(error)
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

    test(
      'two storage providers of different types added at once both get photo settings',
      async () => {
        const userId = await person();
        const ids = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [userId],
          [drive(userId, 'mixed@vroom.test'), webdav(userId)],
          100,
          2
        );
        const prefs = await repos().preferences.getOrCreate(userId);
        const configured = Object.keys(prefs.storageConfig?.providerCategories ?? {});
        expect(configured.sort()).toEqual([...ids].sort());
      },
      TIMEOUT_MS
    );

    test(
      'a storage settings save while a provider is added keeps the settings of the new provider',
      async () => {
        const id = `provider-owner-${++round}`;
        const user = await server.signIn(id);
        await repos().preferences.getOrCreate(id);
        const first = await drive(id, 'first@vroom.test')();
        const custom = { enabled: true, folderPath: '/Custom' };
        const statuses = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [id],
          [
            webdav(id),
            () =>
              user('PUT', '/api/v1/settings', {
                storageConfig: {
                  providerCategories: {
                    [first]: {
                      vehicle_photos: custom,
                      expense_receipts: custom,
                      insurance_docs: custom,
                      odometer_readings: custom,
                    },
                  },
                },
              }).then((r) => String(r.status)),
          ],
          100,
          2
        );
        expect(statuses[1]).toBe('200');
        const prefs = await repos().preferences.getOrCreate(id);
        const categories = prefs.storageConfig?.providerCategories ?? {};
        expect(Object.keys(categories).sort()).toEqual([first, statuses[0]].sort());
        expect(categories[first]?.vehicle_photos?.folderPath).toBe('/Custom');
      },
      TIMEOUT_MS
    );

    test(
      "two deletes of a photo's only two copies: one is refused and the photo keeps a copy",
      async () => {
        const id = `provider-owner-${++round}`;
        const user = await server.signIn(id);
        await repos().preferences.getOrCreate(id);
        const providers = [await drive(id, 'copy@vroom.test')(), await webdav(id)()];
        const photoId = `photo-${id}`;
        await server.query(
          `insert into photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
           values (?, ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 1)`,
          [photoId, id, `car-${id}`]
        );
        for (const providerId of providers) {
          await server.query(
            `insert into photo_refs (id, photo_id, provider_id, storage_ref, status)
             values (?, ?, ?, 'file', 'active')`,
            [`ref-${providerId}`, photoId, providerId]
          );
        }
        const statuses = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [id],
          providers.map(
            (providerId) => () =>
              user('DELETE', `/api/v1/providers/${providerId}`).then((r) => r.status)
          ),
          100,
          2
        );
        expect([...statuses].sort()).toEqual([204, 409]);
        const left = await server.query(
          "select 1 from photo_refs where photo_id = ? and status = 'active'",
          [photoId]
        );
        expect(left).toHaveLength(1);
      },
      TIMEOUT_MS
    );
  }
);
