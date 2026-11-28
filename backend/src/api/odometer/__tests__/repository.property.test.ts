import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { ON_POSTGRES } from '../../../test-helpers/http-client';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { OdometerRepository } from '../repository';

describe('Odometer repository: manual entry CRUD', () => {
  let testDb: TestDatabase;
  let repo: OdometerRepository;

  beforeEach(async () => {
    testDb = await openTestDatabase();

    await testDb.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('u1', 'test@example.com', 'Test User')"
    );
    await testDb.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
    );

    repo = new OdometerRepository(testDb.asyncDb);
  });

  afterEach(() => {
    testDb.close();
  });

  test('create and findById round-trip preserves odometer value', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 999999 }), async (odometerValue) => {
        await testDb.sql.run('DELETE FROM odometer_entries');

        const entry = await repo.create({
          vehicleId: 'v1',
          userId: 'u1',
          odometer: odometerValue,
          recordedAt: new Date('2024-06-15'),
          note: null,
        });

        expect(entry.odometer).toBe(odometerValue);
        expect(entry.vehicleId).toBe('v1');
        expect(entry.userId).toBe('u1');

        const found = await repo.findById(entry.id);
        expect(found).not.toBeNull();
        expect(found?.odometer).toBe(odometerValue);
      }),
      { numRuns: 50 }
    );
  });

  test('v2 odometer_entries table has no linked_entity columns', async () => {
    const cols = await testDb.sql.all<{ name: string }>(
      ON_POSTGRES
        ? "SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'odometer_entries'"
        : "PRAGMA table_info('odometer_entries')"
    );
    const colNames = cols.map((c) => c.name);
    expect(colNames).not.toContain('linked_entity_type');
    expect(colNames).not.toContain('linked_entity_id');
    expect(colNames).toContain('user_id');
  });
});
