import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const USER = 'source-owner';
const TERM = 'source-term';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a source delete that overlaps a photo upload on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let carId = '';
    let expenseId = '';

    beforeAll(async () => {
      server = await openServerApp();
      const owner = await server.signIn(USER);
      const car = await owner('POST', '/api/v1/vehicles', { make: 'Src', model: 'A', year: 2021 });
      carId = ((await car.json()) as { data: { id: string } }).data.id;
      const res = await owner('POST', '/api/v1/expenses', {
        vehicleId: carId,
        category: 'financial',
        date: '2024-02-01T00:00:00.000Z',
        expenseAmount: 40,
      });
      expenseId = ((await res.json()) as { data: { id: string } }).data.id;
      await server.query(
        "update expenses set source_type = 'insurance_term', source_id = ? where id = ?",
        [TERM, expenseId]
      );
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'leaves no photo behind for an expense deleted during the upload',
      async () => {
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [carId],
          [
            () =>
              repos()
                .photos.create({
                  id: 'source-photo',
                  userId: USER,
                  entityType: 'expense',
                  entityId: expenseId,
                  fileName: 'receipt.jpg',
                  mimeType: 'image/jpeg',
                  fileSize: 10,
                })
                .then(
                  () => 'stored',
                  () => 'refused'
                ),
            () => repos().expenses.deleteBySource('insurance_term', TERM, USER).then(String),
          ],
          50
        );
        expect(outcomes).toEqual(['refused', '1']);
        const left = await server.query('select id from photos where entity_id = ?', [expenseId]);
        expect(left).toEqual([]);
      },
      TIMEOUT_MS
    );
  }
);
