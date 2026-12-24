import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../backup';
import { restoreService } from '../restore';

const TIMEOUT_MS = 40_000;
const OWNER = 'restore-share-owner';
const MEMBER = 'restore-share-member';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'share and provider writes that overlap a restore on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let member: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn(OWNER);
      member = await server.signIn(MEMBER);
      expect((await owner('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function deadlocks(): Promise<number> {
      const [row] = await server.query<{ n: number }>(
        'select deadlocks::int as n from pg_stat_database where datname = current_database()'
      );
      return row?.n ?? -1;
    }

    async function car(): Promise<string> {
      round++;
      const res = await owner('POST', '/api/v1/vehicles', {
        make: 'Rest',
        model: `Share ${round}`,
        year: 2020,
      });
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function acceptedShare() {
      const vehicleId = await car();
      const invite = await owner('POST', '/api/v1/shares', {
        vehicleId,
        email: `${MEMBER}@vroom.test`,
        level: 'viewer',
      });
      const id = ((await invite.json()) as { data: { id: string } }).data.id;
      expect((await member('POST', `/api/v1/shares/${id}/accept`)).status).toBe(200);
      return { id, zip: await backupService.exportAsZip(OWNER) };
    }

    const restoring = (zip: Buffer, mode: 'replace' | 'merge') => () =>
      restoreService.restoreFromBackup(OWNER, zip, mode).then(
        () => 'restored',
        (error: unknown) => String(error)
      );

    const status = (request: Promise<Response>) => request.then((r) => String(r.status));

    for (const mode of ['merge', 'replace'] as const) {
      test(
        `a share level change during a ${mode} restore: both finish`,
        async () => {
          const { id, zip } = await acceptedShare();
          const before = await deadlocks();
          const outcomes = await server.whileHolding(
            'select 1 from users where id = ? for update',
            [MEMBER],
            [
              () => status(owner('PUT', `/api/v1/shares/${id}`, { level: 'editor' })),
              restoring(zip, mode),
            ],
            150
          );
          expect(outcomes).toEqual(['200', 'restored']);
          expect(await deadlocks()).toBe(before);
        },
        TIMEOUT_MS
      );

      test(
        `a share revoke during a ${mode} restore: both finish`,
        async () => {
          const { id, zip } = await acceptedShare();
          const before = await deadlocks();
          const outcomes = await server.whileHolding(
            'select 1 from users where id = ? for update',
            [MEMBER],
            [() => status(owner('DELETE', `/api/v1/shares/${id}`)), restoring(zip, mode)],
            150
          );
          expect(outcomes).toEqual(['200', 'restored']);
          expect(await deadlocks()).toBe(before);
        },
        TIMEOUT_MS
      );
    }

    test(
      'removing a storage provider during a restore: both finish',
      async () => {
        const vehicleId = await car();
        const provider = `restore-provider-${round}`;
        const photo = `restore-photo-${round}`;
        const reading = `restore-reading-${round}`;
        await server.query(
          "insert into user_providers (id, user_id, domain, provider_type, display_name, credentials) values (?, ?, 'storage', 'google-drive', 'Drive', 'x')",
          [provider, OWNER]
        );
        await server.query(
          "insert into photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) values (?, ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 10)",
          [photo, OWNER, vehicleId]
        );
        await server.query(
          "insert into photo_refs (id, photo_id, provider_id, storage_ref, status) values (?, ?, ?, 'ref', 'active')",
          [`${photo}-ref`, photo, provider]
        );
        await server.query(
          'insert into odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) values (?, ?, ?, 1000, 1704110400)',
          [reading, vehicleId, OWNER]
        );
        const categories = { enabled: true, folderPath: '/VROOM' };
        await server.query(
          'update user_preferences set backup_config = ?::jsonb, storage_config = ?::jsonb where user_id = ?',
          [
            JSON.stringify({ providers: { [provider]: { enabled: true } } }),
            JSON.stringify({
              defaults: {
                vehicle_photos: provider,
                expense_receipts: provider,
                insurance_docs: provider,
                odometer_readings: provider,
              },
              providerCategories: {
                [provider]: {
                  vehicle_photos: categories,
                  expense_receipts: categories,
                  insurance_docs: categories,
                  odometer_readings: categories,
                },
              },
            }),
            OWNER,
          ]
        );
        const zip = await backupService.exportAsZip(OWNER);
        const before = await deadlocks();
        const outcomes = await server.whileHolding(
          'with p as (select 1 from user_providers where id = ? for key share), r as (select 1 from odometer_entries where id = ? for update) select (select count(*) from p), (select count(*) from r)',
          [provider, reading],
          [
            () => status(owner('DELETE', `/api/v1/providers/${provider}?force=true`)),
            restoring(zip, 'replace'),
          ],
          150,
          2
        );
        expect(outcomes).toEqual(['204', 'restored']);
        expect(await deadlocks()).toBe(before);
        const [prefs] = await server.query<{ storage: string | null; backup: string | null }>(
          'select storage_config::text as storage, backup_config::text as backup from user_preferences where user_id = ?',
          [OWNER]
        );
        expect(prefs?.storage ?? '').not.toContain(provider);
        expect(prefs?.backup ?? '').not.toContain(provider);
      },
      TIMEOUT_MS
    );
  }
);
