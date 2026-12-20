import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../backup';
import { restoreService } from '../restore';

const TIMEOUT_MS = 30_000;
const USER = 'restore-user';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a restore that overlaps a currency change on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
      const owner = await server.signIn(USER);
      expect((await owner('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Rest',
        model: 'Ore',
        year: 2020,
      });
      expect(car.status).toBeLessThan(300);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'waits for a currency change in flight and then refuses the backup',
      async () => {
        const zip = await backupService.exportAsZip(USER);
        const [outcome] = await server.whileHolding(
          "with held as (select 1 from user_preferences where user_id = ? for update) update user_preferences set currency_unit = 'JPY' where user_id = ? and exists (select 1 from held)",
          [USER, USER],
          [
            () =>
              restoreService.restoreFromBackup(USER, zip, 'replace').then(
                () => 'restored',
                (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
              ),
          ]
        );
        expect(outcome).toBe('refused');
      },
      TIMEOUT_MS
    );
  }
);
